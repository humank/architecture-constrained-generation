import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pipelineRefsExist } from "../src/sensors/pipeline-refs-exist.ts";
import { splitCommand, UNRESOLVED } from "../src/sensors/pipeline-model.ts";
import { readGradleBuild } from "../src/sensors/gradle-model.ts";
import { lockAssessment } from "../src/assess.ts";
import type { SensorFinding } from "../src/types.ts";
import { cleanup, editArchText, fails, fixtureRoot, lockFixture } from "./helpers.ts";

/**
 * `pipeline-refs-exist` on domains that are not the sample.
 *
 * parcel-locker is on the `aws-cdk-ts` profile, so the sensor reads a synthesized
 * CloudFormation template; each test writes a small one together with the hand-written
 * source it "came from" and the repository files it calls. etl-batch is on `none`.
 */

const roots: string[] = [];
function domain(name: "parcel-locker" | "etl-batch"): string {
  const r = fixtureRoot(name);
  lockFixture(r);
  roots.push(r);
  return r;
}
afterEach(() => {
  while (roots.length) cleanup(roots.pop()!);
});

function put(root: string, rel: string, body: string): void {
  const abs = join(root, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, body, "utf8");
}

interface ProjectSpec {
  env: Record<string, string>;
  commands: string[];
  artifacts?: { files: string[]; "base-directory"?: string };
  /** `env.variables` in the buildspec itself, which the project's variables override. */
  buildspecEnv?: Record<string, string>;
}

/** A pipeline and the repository it builds, as plain data a test can bend. */
interface Spec {
  repoId: string;
  connection: string;
  projects: { Commit: ProjectSpec; Integration: ProjectSpec; Deploy: ProjectSpec; Web: ProjectSpec };
  files: Record<string, string>;
}

function spec(): Spec {
  return {
    repoId: "acme/parcel-locker",
    connection: "connection/4f1c9e2a",
    projects: {
      Commit: {
        env: { SERVICE_NAME: "locker-service", ENVIRONMENT: "staging" },
        commands: [
          "./gradlew -p services/$SERVICE_NAME clean build test",
          "docker build -f services/$SERVICE_NAME/Dockerfile -t $IMAGE_URI:$CODEBUILD_RESOLVED_SOURCE_VERSION .",
          'echo "TAG=$CODEBUILD_RESOLVED_SOURCE_VERSION" > build_info.env',
        ],
        artifacts: { files: ["services/$SERVICE_NAME/build/**/*", "build_info.env", "charts/**/*"] },
      },
      Integration: {
        env: { SERVICE_NAME: "locker-service" },
        commands: ["./gradlew -p services/$SERVICE_NAME integrationTest"],
      },
      Deploy: {
        env: { SERVICE_NAME: "locker-service", ENVIRONMENT: "staging", SERVICE_PORT: "9090" },
        commands: [
          "helm upgrade --install locker charts/locker --namespace $ENVIRONMENT",
          "kubectl exec deploy/$SERVICE_NAME -n $ENVIRONMENT -- wget -q -O- http://localhost:$SERVICE_PORT/health",
        ],
      },
      Web: {
        env: {},
        commands: ["cd web", "npm ci", "npm run test:unit -- --run", "npx vitest --run"],
      },
    },
    files: {
      gradlew: "#!/bin/sh\n",
      "settings.gradle.kts": 'rootProject.name = "parcel-locker"\ninclude("services:locker-service")\n',
      "build.gradle.kts": 'plugins {\n    java\n}\n\nsubprojects {\n    apply(plugin = "java")\n}\n',
      "services/locker-service/build.gradle.kts":
        'plugins {\n    java\n}\n\ntesting {\n    suites {\n        register<JvmTestSuite>("integrationTest")\n    }\n}\n',
      "services/locker-service/Dockerfile": "FROM eclipse-temurin:21-jre\nEXPOSE 9090\n",
      "charts/locker/Chart.yaml": "apiVersion: v2\nname: locker\n",
      "web/package.json": JSON.stringify({ name: "web", scripts: { "test:unit": "vitest" } }),
      "web/package-lock.json": JSON.stringify({
        lockfileVersion: 3,
        packages: { "": { name: "web" }, "node_modules/vitest": { bin: { vitest: "vitest.mjs" } } },
      }),
    },
  };
}

const SOURCE = "iac/lib/pipeline-stack.ts";

/** Write it all; returns the source line each command was written on. */
function write(root: string, s: Spec): (command: string) => number {
  const lines = [
    "// The hand-written stack the template below was synthesized from.",
    `const repo = '${s.repoId}';`,
    `const connection = \`arn:aws:codestar-connections:eu-west-1:\${account}:${s.connection}\`;`,
  ];
  const at = new Map<string, number>();
  for (const [name, p] of Object.entries(s.projects)) {
    lines.push(`// ${name}`);
    for (const c of p.commands) {
      lines.push(`  '${c}',`);
      if (!at.has(c)) at.set(c, lines.length);
    }
  }
  put(root, SOURCE, `${lines.join("\n")}\n`);

  const resources: Record<string, unknown> = {};
  for (const [name, p] of Object.entries(s.projects)) {
    resources[name] = {
      Type: "AWS::CodeBuild::Project",
      Properties: {
        Name: `locker-${name.toLowerCase()}`,
        Environment: {
          EnvironmentVariables: [
            ...Object.entries(p.env).map(([Name, Value]) => ({ Name, Type: "PLAINTEXT", Value })),
            { Name: "IMAGE_URI", Type: "PLAINTEXT", Value: { "Fn::GetAtt": ["Repo", "Uri"] } },
          ],
        },
        Source: {
          Type: "NO_SOURCE",
          BuildSpec: JSON.stringify({
            version: "0.2",
            ...(p.buildspecEnv ? { env: { variables: p.buildspecEnv } } : {}),
            phases: { build: { commands: p.commands } },
            ...(p.artifacts ? { artifacts: p.artifacts } : {}),
          }),
        },
      },
    };
  }
  const build = (name: string, input: string, output?: string) => ({
    Name: name,
    Actions: [
      {
        ActionTypeId: { Category: "Build", Provider: "CodeBuild" },
        Configuration: { ProjectName: { Ref: name } },
        InputArtifacts: [{ Name: input }],
        ...(output ? { OutputArtifacts: [{ Name: output }] } : {}),
      },
    ],
  });
  resources.Pipeline = {
    Type: "AWS::CodePipeline::Pipeline",
    Properties: {
      Name: "locker",
      Stages: [
        {
          Name: "Source",
          Actions: [
            {
              ActionTypeId: { Category: "Source", Provider: "CodeStarSourceConnection" },
              Configuration: {
                FullRepositoryId: s.repoId,
                ConnectionArn: {
                  "Fn::Join": ["", ["arn:aws:codestar-connections:eu-west-1:", { Ref: "AWS::AccountId" }, `:${s.connection}`]],
                },
                BranchName: "main",
              },
              OutputArtifacts: [{ Name: "SourceOutput" }],
            },
          ],
        },
        build("Commit", "SourceOutput", "BuildOutput"),
        build("Integration", "SourceOutput"),
        build("Web", "SourceOutput"),
        build("Deploy", "BuildOutput"),
      ],
    },
  };
  put(root, "iac/cdk.out/locker-cicd.template.json", JSON.stringify({ Resources: resources }, null, 1));
  for (const [rel, body] of Object.entries(s.files)) put(root, rel, body);
  return (command) => at.get(command)!;
}

function project(edit?: (s: Spec) => void): { root: string; line: (command: string) => number } {
  const root = domain("parcel-locker");
  const s = spec();
  edit?.(s);
  return { root, line: write(root, s) };
}

function only(findings: SensorFinding[], pattern: RegExp): SensorFinding {
  const hits = findings.filter((f) => pattern.test(f.message));
  expect(hits.map((f) => f.message)).toHaveLength(1);
  return hits[0]!;
}

describe("pipeline-refs-exist: a pipeline whose references all resolve", () => {
  test("passes, and says how much it checked", () => {
    const { root } = project();
    const findings = pipelineRefsExist(root);
    expect(fails(findings)).toEqual([]);
    const verdict = findings.find((f) => f.status === "pass");
    expect(verdict?.message).toMatch(/\d+ pipeline reference\(s\) resolve across 4 build\(s\)/);
    expect(verdict?.message).toMatch(/Gradle task/);
    expect(verdict?.message).toMatch(/npm script/);
    expect(verdict?.message).toMatch(/port/);
  });

  test("a task the build registers itself is found, not only plugin tasks", () => {
    // integrationTest exists only because of the JvmTestSuite registration.
    const { root } = project();
    expect(fails(pipelineRefsExist(root)).some((f) => /integrationTest/.test(f.message))).toBe(false);
  });
});

describe("pipeline-refs-exist: one blocking finding per missing reference, at file:line", () => {
  test("a Gradle task no build file defines", () => {
    const { root, line } = project((s) => {
      s.files["services/locker-service/build.gradle.kts"] = "plugins {\n    java\n}\n";
    });
    const f = only(fails(pipelineRefsExist(root)), /integrationTest/);
    expect(f.blocking).toBe(true);
    expect(f.message).toContain(`${SOURCE}:${line("./gradlew -p services/$SERVICE_NAME integrationTest")}`);
    expect(f.message).toContain("is not defined in services/locker-service");
  });

  test("a failure swallowed by `|| true` is still a failure, and says so", () => {
    const { root } = project((s) => {
      s.projects.Commit.commands.push("./gradlew -p services/$SERVICE_NAME dependencyCheckAnalyze || true");
    });
    const f = only(fails(pipelineRefsExist(root)), /dependencyCheckAnalyze/);
    expect(f.message).toMatch(/masked by `\|\| true`/);
  });

  test("a task that may come from a plugin the catalogue does not know warns instead", () => {
    const { root } = project((s) => {
      s.files["services/locker-service/build.gradle.kts"] =
        'plugins {\n    java\n    id("com.acme.magic") version "1.0"\n}\n';
      s.projects.Integration.commands = ["./gradlew -p services/$SERVICE_NAME magicReport"];
    });
    const findings = pipelineRefsExist(root);
    expect(fails(findings).some((f) => /magicReport/.test(f.message))).toBe(false);
    const w = only(findings.filter((f) => f.status === "warn"), /magicReport/);
    expect(w.blocking).toBe(false);
    expect(w.message).toContain("com.acme.magic");
  });

  test("an npm script package.json lacks", () => {
    const { root, line } = project((s) => {
      s.files["web/package.json"] = JSON.stringify({ name: "web", scripts: { test: "vitest" } });
    });
    const f = only(fails(pipelineRefsExist(root)), /npm script "test:unit"/);
    expect(f.message).toContain(`${SOURCE}:${line("npm run test:unit -- --run")}`);
    expect(f.message).toContain("web/package.json");
  });

  test("an npx binary no locked package provides", () => {
    const { root, line } = project((s) => {
      s.projects.Web.commands.push("npx playwright test");
    });
    const f = only(fails(pipelineRefsExist(root)), /npx binary "playwright"/);
    expect(f.message).toContain(`${SOURCE}:${line("npx playwright test")}`);
    expect(f.message).toContain("web/package-lock.json");
  });

  test("a directory the build enters and a file it runs, both missing", () => {
    const { root, line } = project((s) => {
      s.projects.Integration.commands.push("cd services/$SERVICE_NAME/k6", "k6 run --out json=results.json load.js");
    });
    const bad = fails(pipelineRefsExist(root));
    expect(only(bad, /directory services\/locker-service\/k6 /).message).toContain(
      `${SOURCE}:${line("cd services/$SERVICE_NAME/k6")}`,
    );
    // The output file is written by the run, so only the script is a missing input.
    expect(only(bad, /load\.js/).message).toContain("does not exist in the repository");
    expect(bad.some((f) => /results\.json/.test(f.message))).toBe(false);
  });

  test("a path that exists in the repo but not in the artifact the build runs on", () => {
    // The deploy runs on the commit stage's output; take the chart out of it.
    const { root, line } = project((s) => {
      s.projects.Commit.artifacts = { files: ["services/$SERVICE_NAME/build/**/*", "build_info.env"] };
    });
    const f = only(fails(pipelineRefsExist(root)), /charts\/locker/);
    expect(f.message).toContain(`${SOURCE}:${line("helm upgrade --install locker charts/locker --namespace $ENVIRONMENT")}`);
    expect(f.message).toContain("not in input artifact BuildOutput");
    expect(f.message).toContain("locker-commit");
  });

  test("a localhost port the deployed workload does not declare", () => {
    const { root } = project((s) => {
      s.projects.Deploy.env.SERVICE_PORT = "8080";
    });
    const f = only(fails(pipelineRefsExist(root)), /localhost:8080/);
    expect(f.message).toContain("9090 in services/locker-service/Dockerfile");
  });

  test("a source stage still pointing at a template placeholder", () => {
    const { root } = project((s) => {
      s.repoId = "your-org/parcel-locker";
      s.connection = "connection/PLACEHOLDER";
    });
    const bad = fails(pipelineRefsExist(root));
    expect(only(bad, /FullRepositoryId=your-org\/parcel-locker/).message).toContain(`${SOURCE}:2`);
    expect(only(bad, /ConnectionArn=.*PLACEHOLDER/).message).toContain(`${SOURCE}:3`);
  });

  test("a project variable wins over the buildspec's own env.variables, as in CodeBuild", () => {
    const { root } = project((s) => {
      s.projects.Deploy.buildspecEnv = { SERVICE_PORT: "1234" };
    });
    expect(fails(pipelineRefsExist(root))).toEqual([]);
  });

  test("an absolute task path runs on the root project, wherever Gradle was started", () => {
    const { root } = project((s) => {
      s.projects.Integration.commands.push("./gradlew -p services/$SERVICE_NAME :build", "./gradlew -p services/$SERVICE_NAME :bootRun");
    });
    const bad = fails(pipelineRefsExist(root));
    expect(bad.some((f) => /":build"/.test(f.message))).toBe(false);
    expect(only(bad, /":bootRun"/).message).toContain("in the root project");
  });

  test("a reference decided at run time is counted, never guessed", () => {
    const { root } = project((s) => {
      s.projects.Web.commands.unshift("cd $CODEBUILD_SRC_DIR_Extra");
    });
    const findings = pipelineRefsExist(root);
    expect(fails(findings)).toEqual([]);
    expect(findings.find((f) => f.status === "pass")?.message).toMatch(/\d+ not checked/);
  });
});

describe("pipeline-refs-exist: what exists depends on the phase", () => {
  test("at 05-delivery, references into code 08 has not written are deferred, not failed", () => {
    const { root } = project();
    rmSync(join(root, "services"), { recursive: true, force: true });
    const findings = pipelineRefsExist(root, "05-delivery");
    expect(fails(findings)).toEqual([]);
    const deferred = findings.find((f) => f.status === "na");
    expect(deferred?.message).toMatch(/\d+ reference\(s\) point into .*services\//);
    expect(deferred?.message).toContain("09-deploy checks them");
  });

  test("a failure elsewhere does not hide what was deferred", () => {
    const { root } = project((s) => {
      s.files["web/package.json"] = JSON.stringify({ name: "web", scripts: {} });
    });
    rmSync(join(root, "services"), { recursive: true, force: true });
    const findings = pipelineRefsExist(root, "05-delivery");
    expect(fails(findings).some((f) => /test:unit/.test(f.message))).toBe(true);
    expect(findings.some((f) => f.status === "na" && /09-deploy checks them/.test(f.message))).toBe(true);
  });

  test("at 09-deploy nothing is deferred", () => {
    const { root } = project();
    rmSync(join(root, "services"), { recursive: true, force: true });
    const bad = fails(pipelineRefsExist(root, "09-deploy"));
    expect(bad.some((f) => /services\/locker-service/.test(f.message))).toBe(true);
  });

  test("a stack that was never synthesized: n/a at 05, a failure at 09", () => {
    const root = domain("parcel-locker");
    put(root, "iac/lib/pipeline-stack.ts", "export class PipelineStack {}\n");
    const early = pipelineRefsExist(root, "05-delivery");
    expect(early[0]!.status).toBe("na");
    expect(early[0]!.message).toMatch(/cdk synth/);
    const late = pipelineRefsExist(root, "09-deploy");
    expect(late[0]!.status).toBe("fail");
    expect(late[0]!.message).toMatch(/cdk synth/);
  });

  test("no pipeline at all is n/a, naming where it looked", () => {
    const findings = pipelineRefsExist(domain("parcel-locker"));
    expect(findings).toHaveLength(1);
    expect(findings[0]!.status).toBe("na");
    expect(findings[0]!.message).toContain("iac/cdk.out/*.template.json");
  });

  test("a profile with no pipeline format reports n/a, never pass", () => {
    const findings = pipelineRefsExist(domain("etl-batch"));
    expect(findings).toHaveLength(1);
    expect(findings[0]!.status).toBe("na");
    expect(findings[0]!.blocking).toBe(false);
    expect(findings[0]!.message).toMatch(/profile "none" knows no pipeline/);
  });
});

describe("pipeline-refs-exist: a buildspec in the repo (terraform-aws)", () => {
  test("reads the buildspec and reports its own lines", () => {
    const root = domain("parcel-locker");
    editArchText(root, "assessment-2.yaml", (t) =>
      t.replace("profile: aws-cdk-ts", "profile: terraform-aws").replace("iac: cdk-typescript", "iac: terraform"),
    );
    lockAssessment("assessment-2", root);
    put(root, "web/package.json", JSON.stringify({ name: "web", scripts: { build: "vite build" } }));
    put(
      root,
      "buildspec.yml",
      ["version: 0.2", "phases:", "  build:", "    commands:", "      - cd web", "      - npm run build", "      - npm run e2e", ""].join(
        "\n",
      ),
    );
    const bad = fails(pipelineRefsExist(root));
    expect(bad).toHaveLength(1);
    expect(bad[0]!.message).toMatch(/^buildspec\.yml:7: npm script "e2e"/);
  });
});

describe("the shell reader", () => {
  test("expands what the environment knows and marks what it does not", () => {
    const [seg] = splitCommand("cd services/$SERVICE_NAME/${SUB}", { SERVICE_NAME: "a", SUB: null });
    expect(seg!.words[1]).toBe(`services/a/${UNRESOLVED}`);
  });

  test("splits lists and knows what `|| true` swallows", () => {
    const segs = splitCommand("make lint && make test || true; echo done", {});
    expect(segs.map((s) => s.words.join(" "))).toEqual(["make lint", "make test", "true", "echo done"]);
    expect(segs.map((s) => s.masked)).toEqual([true, true, false, false]);
  });

  test("does not split inside quotes or command substitution", () => {
    const segs = splitCommand('export T=$(cat f | grep x) && echo "a | b"', {});
    expect(segs).toHaveLength(2);
    expect(segs[1]!.words[1]).toBe("a | b");
  });
});

describe("the Gradle reader", () => {
  test("allprojects {} reaches the root and every subproject; subprojects {} only the subprojects", () => {
    const root = mkdtempSync(join(tmpdir(), "acg-gradle-"));
    roots.push(root);
    put(root, "settings.gradle.kts", 'include("services:a", "services:b")\n');
    put(
      root,
      "build.gradle.kts",
      [
        "allprojects {",
        '    apply(plugin = "com.example.everywhere")',
        '    tasks.register("everywhereTask")',
        "}",
        "subprojects {",
        '    apply(plugin = "java")',
        '    tasks.register("belowTask")',
        "}",
        'tasks.register("rootTask")',
        "",
      ].join("\n"),
    );
    put(root, "services/a/build.gradle.kts", 'plugins {\n    id("com.example.everywhere")\n}\n');
    const build = readGradleBuild(root)!;
    const at = (path: string) => build.projects.find((p) => p.path === path)!;

    expect(at(":").tasks.has("everywhereTask")).toBe(true);
    expect(at(":").tasks.has("rootTask")).toBe(true);
    expect(at(":").tasks.has("belowTask")).toBe(false);
    expect(at(":").tasks.has("compileJava")).toBe(false);
    for (const sub of [":services:a", ":services:b"]) {
      expect(at(sub).tasks.has("everywhereTask"), sub).toBe(true);
      expect(at(sub).tasks.has("belowTask"), sub).toBe(true);
      expect(at(sub).tasks.has("compileJava"), sub).toBe(true);
      expect(at(sub).tasks.has("rootTask"), sub).toBe(false);
    }
    // An unknown plugin applied by allprojects {} and again by the project is named once.
    expect(at(":").unknownPlugins).toEqual(["com.example.everywhere"]);
    expect(at(":services:a").unknownPlugins).toEqual(["com.example.everywhere"]);
  });
});
