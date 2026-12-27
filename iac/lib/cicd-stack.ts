import * as cdk from 'aws-cdk-lib';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as codebuild from 'aws-cdk-lib/aws-codebuild';
import * as codepipeline from 'aws-cdk-lib/aws-codepipeline';
import * as codepipeline_actions from 'aws-cdk-lib/aws-codepipeline-actions';
import * as eks from 'aws-cdk-lib/aws-eks';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import { Construct } from 'constructs';
import { EnvironmentConfig } from '../config/types';

// ---------------------------------------------------------------------------
// Props
// ---------------------------------------------------------------------------

interface CiCdStackProps extends cdk.StackProps {
  config: EnvironmentConfig;
  cluster: eks.Cluster;
  /** S3 bucket that hosts the frontend SPA (from FrontendStack) */
  frontendBucket: s3.IBucket;
  /** CloudFront distribution to invalidate after frontend deploy */
  distribution: cloudfront.IDistribution;
}

// ---------------------------------------------------------------------------
// Helper – backend service descriptor
// ---------------------------------------------------------------------------

interface ServiceDescriptor {
  /** Short name used in resource IDs (e.g. "ordering") */
  short: string;
  /** Full service name matching directory / ECR repo (e.g. "ordering-service") */
  full: string;
  /** Whether this service has a dedicated acceptance-test stage */
  hasAcceptanceTests: boolean;
  /** Whether this service has a dedicated contract-test stage */
  hasContractTests: boolean;
  /** Whether this service has a dedicated performance-test stage */
  hasPerformanceTests: boolean;
  /** Key of this service under `services:` in k8s/coffeeshop/values.yaml */
  chartKey: string;
  /** Port the service listens on (server.port, EXPOSE, values.yaml services.<key>.port) */
  port: number;
}

const BACKEND_SERVICES: ServiceDescriptor[] = [
  {
    short: 'ordering',
    full: 'ordering-service',
    hasAcceptanceTests: true,
    hasContractTests: true,
    hasPerformanceTests: true,
    chartKey: 'ordering',
    port: 8081,
  },
  {
    short: 'preparation',
    full: 'preparation-service',
    hasAcceptanceTests: true,
    hasContractTests: true,
    hasPerformanceTests: false,
    chartKey: 'preparation',
    port: 8082,
  },
  {
    short: 'inventory',
    full: 'inventory-service',
    hasAcceptanceTests: true,
    hasContractTests: true,
    hasPerformanceTests: false,
    chartKey: 'inventory',
    port: 8083,
  },
  {
    short: 'reporting',
    full: 'reporting-service',
    hasAcceptanceTests: false,
    hasContractTests: false,
    hasPerformanceTests: false,
    chartKey: 'reporting',
    port: 8084,
  },
];

/** Helm used by the deploy stage; >= 3.14 for --reset-then-reuse-values. */
const HELM_VERSION = 'v3.16.4';
/** kubectl used by the deploy stage: the cluster's minor version (KubernetesVersion.V1_31). */
const KUBECTL_VERSION = 'v1.31.4';

// ===========================================================================
// Stack
// ===========================================================================

export class CiCdStack extends cdk.Stack {
  public readonly ecrRepos: Record<string, ecr.Repository>;

  constructor(scope: Construct, id: string, props: CiCdStackProps) {
    super(scope, id, props);

    const { config, cluster, frontendBucket, distribution } = props;
    const prefix = `coffeeshop-${config.environment}`;

    // -----------------------------------------------------------------------
    // Configuration – parameterised via CDK context / config
    // -----------------------------------------------------------------------

    const githubOwner = this.node.tryGetContext('githubOwner') ?? 'your-org';
    const githubRepo = this.node.tryGetContext('githubRepo') ?? 'coffeeshop';
    const githubBranch = this.node.tryGetContext('githubBranch') ?? 'main';

    // CodeStar connection ARN – must be created once in the console / CLI
    const codestarConnectionArn =
      this.node.tryGetContext('codestarConnectionArn') ??
      `arn:aws:codestar-connections:${config.region}:${cdk.Aws.ACCOUNT_ID}:connection/PLACEHOLDER`;

    // -----------------------------------------------------------------------
    // 1. ECR Repositories — one per backend service
    // -----------------------------------------------------------------------

    this.ecrRepos = {};
    const serviceNames = BACKEND_SERVICES.map((s) => s.full);

    serviceNames.forEach((service) => {
      this.ecrRepos[service] = new ecr.Repository(this, `Ecr-${service}`, {
        repositoryName: `${prefix}/${service}`,
        lifecycleRules: [
          {
            description: 'Keep last 10 images',
            maxImageCount: 10,
            rulePriority: 1,
          },
        ],
        imageScanOnPush: true,
        encryption: ecr.RepositoryEncryption.AES_256,
        removalPolicy:
          config.environment === 'production'
            ? cdk.RemovalPolicy.RETAIN
            : cdk.RemovalPolicy.DESTROY,
      });
    });

    // -----------------------------------------------------------------------
    // 2. Shared artifact bucket for all pipelines
    // -----------------------------------------------------------------------

    // Let CDK auto-generate the bucket name to avoid cross-account/region collisions
    const artifactBucket = new s3.Bucket(this, 'PipelineArtifacts', {
      encryption: s3.BucketEncryption.S3_MANAGED,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      removalPolicy:
        config.environment === 'production'
          ? cdk.RemovalPolicy.RETAIN
          : cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: config.environment !== 'production',
      lifecycleRules: [{ expiration: cdk.Duration.days(30) }],
    });

    // -----------------------------------------------------------------------
    // 3. CodeBuild helper factories
    // -----------------------------------------------------------------------

    const commonEnvVars: Record<string, codebuild.BuildEnvironmentVariable> = {
      AWS_ACCOUNT_ID: { value: cdk.Aws.ACCOUNT_ID },
      AWS_DEFAULT_REGION: { value: config.region },
      ENVIRONMENT: { value: config.environment },
      EKS_CLUSTER_NAME: { value: cluster.clusterName },
    };

    const dockerEnv: codebuild.BuildEnvironment = {
      buildImage: codebuild.LinuxBuildImage.STANDARD_7_0,
      computeType: codebuild.ComputeType.MEDIUM,
      privileged: true, // required for Docker builds
    };

    const standardEnv: codebuild.BuildEnvironment = {
      buildImage: codebuild.LinuxBuildImage.STANDARD_7_0,
      computeType: codebuild.ComputeType.MEDIUM,
      privileged: false,
    };

    /**
     * install phase for every project that runs Gradle: the build uses a Java 21
     * toolchain and has no toolchain resolver, so pin the image's JDK to 21.
     */
    const javaInstallPhase = {
      'runtime-versions': { java: 'corretto21' },
    };

    /** Create a CodeBuild project scoped to a service + stage. */
    const makeProject = (
      idSuffix: string,
      projectName: string,
      environment: codebuild.BuildEnvironment,
      buildSpec: codebuild.BuildSpec,
      extraEnv?: Record<string, codebuild.BuildEnvironmentVariable>,
      timeoutMinutes = 15,
    ): codebuild.Project => {
      return new codebuild.Project(this, idSuffix, {
        projectName,
        environment,
        timeout: cdk.Duration.minutes(timeoutMinutes),
        environmentVariables: { ...commonEnvVars, ...extraEnv },
        buildSpec,
      });
    };

    // -----------------------------------------------------------------------
    // 4. Backend service pipelines (one per service)
    // -----------------------------------------------------------------------

    BACKEND_SERVICES.forEach((svc) => {
      const svcEnvVars: Record<string, codebuild.BuildEnvironmentVariable> = {
        SERVICE_NAME: { value: svc.full },
        ECR_REPO_URI: { value: this.ecrRepos[svc.full].repositoryUri },
      };

      // -- Source artifact & output ------------------------------------------

      const sourceOutput = new codepipeline.Artifact('SourceOutput');
      const buildOutput = new codepipeline.Artifact('BuildOutput');

      // -- Source action (CodeStar → GitHub) ---------------------------------

      const sourceAction = new codepipeline_actions.CodeStarConnectionsSourceAction({
        actionName: 'GitHub_Source',
        connectionArn: codestarConnectionArn,
        owner: githubOwner,
        repo: githubRepo,
        branch: githubBranch,
        output: sourceOutput,
        triggerOnPush: true,
      });

      // -- Stage 1: Commit (~10 min) -----------------------------------------

      const commitProject = makeProject(
        `Commit-${svc.short}`,
        `${prefix}-${svc.short}-commit`,
        dockerEnv,
        codebuild.BuildSpec.fromObject({
          version: '0.2',
          phases: {
            install: javaInstallPhase,
            pre_build: {
              commands: [
                'echo Logging in to Amazon ECR...',
                'aws ecr get-login-password --region $AWS_DEFAULT_REGION | docker login --username AWS --password-stdin $AWS_ACCOUNT_ID.dkr.ecr.$AWS_DEFAULT_REGION.amazonaws.com',
                // Set before `build` so post_build (which runs even when build
                // fails) never sees an empty tag.
                'export IMAGE_TAG=$CODEBUILD_RESOLVED_SOURCE_VERSION',
              ],
            },
            build: {
              commands: [
                'echo "=== Commit stage: compile, unit tests, SCA ==="',
                // Run the root Gradle wrapper against this service's project;
                // there is no wrapper inside services/<name>. Stay at the source
                // root so post_build writes build_info.env where `artifacts`
                // expects it.
                './gradlew -p services/$SERVICE_NAME clean build test',
                // TODO: re-add `checkstyleMain spotbugsMain` once the checkstyle
                // and spotbugs plugins are applied in build.gradle.kts; the tasks
                // do not exist today, so the line could only fail the build.
                './gradlew -p services/$SERVICE_NAME dependencyCheckAnalyze || true',
                'echo "=== Building Docker image ==="',
                // Same build as docker-compose.yaml: repo root as context, the
                // service's Dockerfile selected with -f.
                'docker build -f services/$SERVICE_NAME/Dockerfile -t $ECR_REPO_URI:$IMAGE_TAG .',
              ],
            },
            post_build: {
              commands: [
                'docker push $ECR_REPO_URI:$IMAGE_TAG',
                'echo "IMAGE_TAG=$IMAGE_TAG" > build_info.env',
                'echo Build completed on `date`',
              ],
            },
          },
          artifacts: {
            // k8s/ and scripts/ci/ travel with the build: the deploy stage runs on
            // this artifact, not on the source, and installs the Helm chart from it.
            files: ['services/$SERVICE_NAME/build/**/*', 'build_info.env', 'k8s/**/*', 'scripts/ci/**/*'],
            'discard-paths': 'no',
          },
        }),
        svcEnvVars,
        10,
      );

      this.ecrRepos[svc.full].grantPullPush(commitProject);

      // -- Stage 2: Integration Test -----------------------------------------

      const integrationProject = makeProject(
        `IntegrationTest-${svc.short}`,
        `${prefix}-${svc.short}-integration`,
        dockerEnv,
        codebuild.BuildSpec.fromObject({
          version: '0.2',
          phases: {
            install: javaInstallPhase,
            build: {
              commands: [
                'echo "=== Integration tests (Testcontainers + LocalStack) ==="',
                './gradlew -p services/$SERVICE_NAME integrationTest',
              ],
            },
          },
          reports: {
            IntegrationTests: {
              files: ['**/TEST-*.xml'],
              'base-directory': 'services/$SERVICE_NAME/build/test-results/integrationTest',
              'file-format': 'JUNITXML',
            },
          },
        }),
        svcEnvVars,
        15,
      );

      // -- Stage 3: Acceptance Test (BDD / Gherkin) --------------------------

      let acceptanceProject: codebuild.Project | undefined;
      if (svc.hasAcceptanceTests) {
        acceptanceProject = makeProject(
          `AcceptanceTest-${svc.short}`,
          `${prefix}-${svc.short}-acceptance`,
          dockerEnv,
          codebuild.BuildSpec.fromObject({
            version: '0.2',
            phases: {
              install: javaInstallPhase,
              build: {
                commands: [
                  'echo "=== BDD acceptance tests (Cucumber) ==="',
                  './gradlew -p services/$SERVICE_NAME acceptanceTest',
                ],
              },
            },
            reports: {
              AcceptanceTests: {
                files: ['**/*.json'],
                'base-directory': 'services/$SERVICE_NAME/build/reports/cucumber',
                'file-format': 'CUCUMBERJSON',
              },
            },
          }),
          svcEnvVars,
          10,
        );
      }

      // -- Stage 4: Contract Test (Pact) -------------------------------------

      let contractProject: codebuild.Project | undefined;
      if (svc.hasContractTests) {
        contractProject = makeProject(
          `ContractTest-${svc.short}`,
          `${prefix}-${svc.short}-contract`,
          standardEnv,
          codebuild.BuildSpec.fromObject({
            version: '0.2',
            phases: {
              install: javaInstallPhase,
              build: {
                commands: [
                  'echo "=== Pact contract verification ==="',
                  './gradlew -p services/$SERVICE_NAME pactVerify',
                ],
              },
            },
          }),
          svcEnvVars,
          5,
        );
      }

      // -- Stage 5: Performance Test (k6) ------------------------------------

      let performanceProject: codebuild.Project | undefined;
      if (svc.hasPerformanceTests) {
        performanceProject = makeProject(
          `PerformanceTest-${svc.short}`,
          `${prefix}-${svc.short}-performance`,
          standardEnv,
          codebuild.BuildSpec.fromObject({
            version: '0.2',
            phases: {
              install: {
                commands: [
                  'curl -sL https://github.com/grafana/k6/releases/download/v0.49.0/k6-v0.49.0-linux-amd64.tar.gz | tar xz',
                  'mv k6-v0.49.0-linux-amd64/k6 /usr/local/bin/',
                ],
              },
              build: {
                commands: [
                  'echo "=== k6 performance tests ==="',
                  'cd services/$SERVICE_NAME/k6',
                  'k6 run --out json=results.json load-test.js',
                ],
              },
            },
          }),
          svcEnvVars,
          10,
        );
      }

      // -- Stage 6+7: Deploy (staging health-check, then production) ---------

      // Same chart and release as scripts/deploy.sh: one `coffeeshop` release of
      // k8s/coffeeshop per environment, in the namespace named after the environment
      // (compute-stack creates it). Each service pipeline upgrades only its own image;
      // --reset-then-reuse-values keeps the other services at their last release.
      const deployProject = makeProject(
        `Deploy-${svc.short}`,
        `${prefix}-${svc.short}-deploy`,
        standardEnv,
        codebuild.BuildSpec.fromObject({
          version: '0.2',
          phases: {
            install: {
              commands: [
                // Pinned to the cluster's minor version, and checked against the
                // published sha256 before either binary is installed.
                `curl -fsSLO https://dl.k8s.io/release/${KUBECTL_VERSION}/bin/linux/amd64/kubectl`,
                `curl -fsSLO https://dl.k8s.io/release/${KUBECTL_VERSION}/bin/linux/amd64/kubectl.sha256`,
                'echo "$(cat kubectl.sha256)  kubectl" | sha256sum --check',
                'chmod +x kubectl && mv kubectl /usr/local/bin/',
                `curl -fsSLO https://get.helm.sh/helm-${HELM_VERSION}-linux-amd64.tar.gz`,
                `curl -fsSLO https://get.helm.sh/helm-${HELM_VERSION}-linux-amd64.tar.gz.sha256sum`,
                `sha256sum --check helm-${HELM_VERSION}-linux-amd64.tar.gz.sha256sum`,
                `tar xzf helm-${HELM_VERSION}-linux-amd64.tar.gz`,
                'mv linux-amd64/helm /usr/local/bin/helm',
                'aws eks update-kubeconfig --name $EKS_CLUSTER_NAME --region $AWS_DEFAULT_REGION',
              ],
            },
            build: {
              commands: [
                'echo "=== Deploying $SERVICE_NAME to EKS ==="',
                'export IMAGE_TAG=$(cat build_info.env | grep IMAGE_TAG | cut -d= -f2)',
                // Every service pipeline upgrades the same release; the wrapper waits
                // out a concurrent upgrade instead of failing on Helm's release lock.
                'bash scripts/ci/helm-upgrade.sh coffeeshop k8s/coffeeshop --namespace $ENVIRONMENT --reset-then-reuse-values --set global.namespace=$ENVIRONMENT --set global.image.registry=$AWS_ACCOUNT_ID.dkr.ecr.$AWS_DEFAULT_REGION.amazonaws.com --set services.$CHART_KEY.image.repository=$IMAGE_REPOSITORY --set services.$CHART_KEY.image.tag=$IMAGE_TAG --wait --timeout 10m',
                'kubectl rollout status deployment/$SERVICE_NAME -n $ENVIRONMENT --timeout=300s',
                'echo "=== Health check ==="',
                // The JRE image has wget, not curl (the Dockerfiles' HEALTHCHECK uses it).
                'kubectl exec deploy/$SERVICE_NAME -n $ENVIRONMENT -- wget -q -O- http://localhost:$SERVICE_PORT/actuator/health',
              ],
            },
          },
        }),
        {
          ...svcEnvVars,
          CHART_KEY: { value: svc.chartKey },
          SERVICE_PORT: { value: String(svc.port) },
          IMAGE_REPOSITORY: { value: `${prefix}/${svc.full}` },
        },
        30, // fits scripts/ci/helm-upgrade.sh: up to 11.5 min lock wait + our own 10 min upgrade
      );

      deployProject.addToRolePolicy(
        new iam.PolicyStatement({
          actions: ['eks:DescribeCluster'],
          resources: [cluster.clusterArn],
        }),
      );

      // Kubernetes access for the deploy role: an EKS access entry, scoped to this
      // environment's namespace with the managed Edit policy (Deployments, Services,
      // Ingress, HPA, PDB, ConfigMaps, Helm's release Secrets, pods/exec). Without it
      // `aws eks update-kubeconfig` succeeds and every kubectl/helm call is
      // Unauthorized. An access entry rather than an aws-auth mapping: aws-auth lives
      // in the compute stack, and adding this stack's role to it would make the two
      // stacks depend on each other.
      new eks.AccessEntry(this, `DeployAccess-${svc.short}`, {
        cluster,
        principal: deployProject.role!.roleArn,
        accessPolicies: [
          eks.AccessPolicy.fromAccessPolicyName('AmazonEKSEditPolicy', {
            accessScopeType: eks.AccessScopeType.NAMESPACE,
            namespaces: [config.environment],
          }),
        ],
      });

      // -- Assemble the pipeline ---------------------------------------------

      const stages: codepipeline.StageProps[] = [
        {
          stageName: 'Source',
          actions: [sourceAction],
        },
        {
          stageName: 'Commit',
          actions: [
            new codepipeline_actions.CodeBuildAction({
              actionName: 'Commit_Build_Test',
              project: commitProject,
              input: sourceOutput,
              outputs: [buildOutput],
            }),
          ],
        },
        {
          stageName: 'IntegrationTest',
          actions: [
            new codepipeline_actions.CodeBuildAction({
              actionName: 'Integration_Tests',
              project: integrationProject,
              input: sourceOutput,
            }),
          ],
        },
      ];

      if (acceptanceProject) {
        stages.push({
          stageName: 'AcceptanceTest',
          actions: [
            new codepipeline_actions.CodeBuildAction({
              actionName: 'BDD_Acceptance_Tests',
              project: acceptanceProject,
              input: sourceOutput,
            }),
          ],
        });
      }

      if (contractProject) {
        stages.push({
          stageName: 'ContractTest',
          actions: [
            new codepipeline_actions.CodeBuildAction({
              actionName: 'Pact_Contract_Tests',
              project: contractProject,
              input: sourceOutput,
            }),
          ],
        });
      }

      if (performanceProject) {
        stages.push({
          stageName: 'PerformanceTest',
          actions: [
            new codepipeline_actions.CodeBuildAction({
              actionName: 'K6_Performance_Tests',
              project: performanceProject,
              input: sourceOutput,
            }),
          ],
        });
      }

      // Manual approval gate before production
      stages.push({
        stageName: 'Approval',
        actions: [
          new codepipeline_actions.ManualApprovalAction({
            actionName: 'Production_Approval',
            additionalInformation: `Approve deployment of ${svc.full} to production?`,
          }),
        ],
      });

      stages.push({
        stageName: 'ProductionDeploy',
        actions: [
          new codepipeline_actions.CodeBuildAction({
            actionName: 'Deploy_To_EKS',
            project: deployProject,
            input: buildOutput,
          }),
        ],
      });

      new codepipeline.Pipeline(this, `Pipeline-${svc.short}`, {
        pipelineName: `${prefix}-${svc.short}`,
        pipelineType: codepipeline.PipelineType.V2,
        artifactBucket,
        restartExecutionOnUpdate: false,
        stages,
      });
    }); // end BACKEND_SERVICES.forEach

    // -----------------------------------------------------------------------
    // 5. Frontend pipeline
    // -----------------------------------------------------------------------

    const feSourceOutput = new codepipeline.Artifact('FE_SourceOutput');
    const feBuildOutput = new codepipeline.Artifact('FE_BuildOutput');

    const feSourceAction = new codepipeline_actions.CodeStarConnectionsSourceAction({
      actionName: 'GitHub_Source',
      connectionArn: codestarConnectionArn,
      owner: githubOwner,
      repo: githubRepo,
      branch: githubBranch,
      output: feSourceOutput,
      triggerOnPush: true,
    });

    // -- FE Commit stage (tsc, lint, unit tests, build) ----------------------

    const feCommitProject = makeProject(
      'FE-Commit',
      `${prefix}-frontend-commit`,
      {
        buildImage: codebuild.LinuxBuildImage.STANDARD_7_0,
        computeType: codebuild.ComputeType.SMALL,
      },
      codebuild.BuildSpec.fromObject({
        version: '0.2',
        phases: {
          install: {
            'runtime-versions': { nodejs: '20' },
            commands: ['cd frontend', 'npm ci'],
          },
          build: {
            commands: [
              'echo "=== FE commit: tsc, lint, unit tests, build ==="',
              'npx tsc --noEmit',
              'npm run lint',
              'npm run test -- --run',
              'npm run build',
            ],
          },
        },
        artifacts: {
          'base-directory': 'frontend/dist',
          files: ['**/*'],
        },
      }),
      {},
      10,
    );

    // -- FE Integration / Component tests ------------------------------------

    const feIntegrationProject = makeProject(
      'FE-IntegrationTest',
      `${prefix}-frontend-integration`,
      {
        buildImage: codebuild.LinuxBuildImage.STANDARD_7_0,
        computeType: codebuild.ComputeType.SMALL,
      },
      codebuild.BuildSpec.fromObject({
        version: '0.2',
        phases: {
          install: {
            'runtime-versions': { nodejs: '20' },
            commands: ['cd frontend', 'npm ci'],
          },
          build: {
            commands: [
              'echo "=== FE component tests (Testing Library + MSW) ==="',
              'npm run test:component -- --run',
            ],
          },
        },
      }),
      {},
      10,
    );

    // -- FE E2E tests (Playwright + Lighthouse) ------------------------------

    const feE2eProject = makeProject(
      'FE-E2ETest',
      `${prefix}-frontend-e2e`,
      {
        buildImage: codebuild.LinuxBuildImage.STANDARD_7_0,
        computeType: codebuild.ComputeType.MEDIUM,
      },
      codebuild.BuildSpec.fromObject({
        version: '0.2',
        phases: {
          install: {
            'runtime-versions': { nodejs: '20' },
            commands: [
              'cd frontend',
              'npm ci',
              'npx playwright install --with-deps chromium',
            ],
          },
          build: {
            commands: [
              'echo "=== E2E (Playwright) + Lighthouse CI ==="',
              'npx playwright test',
              'npx lhci autorun || true',
            ],
          },
        },
        reports: {
          E2ETests: {
            files: ['**/results.xml'],
            'base-directory': 'frontend/test-results',
            'file-format': 'JUNITXML',
          },
        },
      }),
      {},
      15,
    );

    // -- FE Deploy (S3 + CloudFront invalidation) ----------------------------

    const feDeployProject = makeProject(
      'FE-Deploy',
      `${prefix}-frontend-deploy`,
      {
        buildImage: codebuild.LinuxBuildImage.STANDARD_7_0,
        computeType: codebuild.ComputeType.SMALL,
      },
      codebuild.BuildSpec.fromObject({
        version: '0.2',
        phases: {
          build: {
            commands: [
              'echo "=== Deploying frontend to S3 ==="',
              `aws s3 sync . s3://${frontendBucket.bucketName}/ --delete`,
              'echo "=== Invalidating CloudFront ==="',
              `aws cloudfront create-invalidation --distribution-id ${distribution.distributionId} --paths "/*"`,
            ],
          },
        },
      }),
      {},
      10,
    );

    frontendBucket.grantReadWrite(feDeployProject);
    feDeployProject.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['cloudfront:CreateInvalidation'],
        resources: [
          `arn:aws:cloudfront::${cdk.Aws.ACCOUNT_ID}:distribution/${distribution.distributionId}`,
        ],
      }),
    );

    // -- Assemble frontend pipeline ------------------------------------------

    new codepipeline.Pipeline(this, 'Pipeline-frontend', {
      pipelineName: `${prefix}-frontend`,
      pipelineType: codepipeline.PipelineType.V2,
      artifactBucket,
      restartExecutionOnUpdate: false,
      stages: [
        {
          stageName: 'Source',
          actions: [feSourceAction],
        },
        {
          stageName: 'Commit',
          actions: [
            new codepipeline_actions.CodeBuildAction({
              actionName: 'FE_Commit_Build_Test',
              project: feCommitProject,
              input: feSourceOutput,
              outputs: [feBuildOutput],
            }),
          ],
        },
        {
          stageName: 'IntegrationTest',
          actions: [
            new codepipeline_actions.CodeBuildAction({
              actionName: 'FE_Component_Tests',
              project: feIntegrationProject,
              input: feSourceOutput,
            }),
          ],
        },
        {
          stageName: 'E2ETest',
          actions: [
            new codepipeline_actions.CodeBuildAction({
              actionName: 'Playwright_Lighthouse',
              project: feE2eProject,
              input: feSourceOutput,
            }),
          ],
        },
        {
          stageName: 'Approval',
          actions: [
            new codepipeline_actions.ManualApprovalAction({
              actionName: 'Production_Approval',
              additionalInformation: 'Approve frontend deployment to production?',
            }),
          ],
        },
        {
          stageName: 'Deploy',
          actions: [
            new codepipeline_actions.CodeBuildAction({
              actionName: 'S3_CloudFront_Deploy',
              project: feDeployProject,
              input: feBuildOutput,
            }),
          ],
        },
      ],
    });

    // -----------------------------------------------------------------------
    // 6. Outputs
    // -----------------------------------------------------------------------

    serviceNames.forEach((service) => {
      new cdk.CfnOutput(this, `EcrUri-${service}`, {
        value: this.ecrRepos[service].repositoryUri,
      });
    });

    new cdk.CfnOutput(this, 'ArtifactBucket', {
      value: artifactBucket.bucketName,
    });
  }
}
