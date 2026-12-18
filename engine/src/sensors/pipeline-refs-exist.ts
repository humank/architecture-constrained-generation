import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, posix } from "node:path";
import { parse } from "yaml";
import type { SensorFinding } from "../types.ts";
import { repoRoot } from "../load.ts";
import { loadGraph } from "../graph.ts";
import { activeProfile, type Profile } from "../profile.ts";
import { fail, na, pass, warn } from "./util.ts";
import {
  TOKEN,
  UNRESOLVED,
  definitionSources,
  escapeRe,
  expandGlob,
  isDir,
  readPipeline,
  splitCommand,
  type Job,
  type SourceSetting,
} from "./pipeline-model.ts";
import { readGradleBuild, resolveTask, type GradleBuild, type GradleProject } from "./gradle-model.ts";

const SENSOR = "pipeline-refs-exist";

/**
 * A pipeline that calls what the repository does not have.
 *
 * The survey that prompted this found a generated pipeline calling four Gradle tasks
 * no build file defines, an npm script `package.json` lacks, a load-test file nobody
 * wrote, a kustomize overlay directory that never existed, a health check on a port no
 * service listens on, and a source stage still pointing at `your-org/coffeeshop`.
 * Every one of those is decidable from the files, and every one would only surface
 * when the pipeline first ran in the cloud — so this sensor decides them at the gate.
 *
 * What it reads is the profile's business (`pipeline.definitions`): the synthesized
 * CloudFormation for CDK, buildspec files for Terraform, nothing for a project with no
 * pipeline (n/a). What it checks is the engine's:
 *
 * - every Gradle task a build runs is defined for the project it runs in
 * - every `npm run` script is in that directory's `package.json`; every `npx` binary is
 *   provided by a locked package, not fetched unpinned at run time
 * - every directory it enters and every repository file it names exists — and exists in
 *   the artifact that build actually receives, not just somewhere in the repository
 * - every `localhost` port is one the workload it deploys declares
 * - no source-stage setting is still a template placeholder
 *
 * A value only the deploy-time service knows (an account id, a commit hash) cannot be
 * checked and is counted as such, never guessed at.
 *
 * At 05-delivery the services and the frontend do not exist yet on a new project — they
 * are 08-implementation's output. A reference into code that a later phase has not
 * produced is reported n/a and checked again at 09-deploy, where nothing is deferred.
 */
export function pipelineRefsExist(root = repoRoot(), phase?: string): SensorFinding[] {
  const { profile, reason } = activeProfile(root);
  const definitions = profile.pipeline.definitions;
  if (definitions.length === 0) {
    return [na(SENSOR, `profile "${profile.id}" knows no pipeline definition to read (${reason})`)];
  }
  const later = laterOutputs(phase);
  const strict = later.length === 0;
  const model = readPipeline(root, definitions);
  const looked = definitions.map((d) => d.glob).join(", ");

  if (model.files.length === 0) {
    const sources = definitionSources(root, definitions);
    if (sources.length > 0 && strict) {
      return [
        fail(
          SENSOR,
          `${sources.join(", ")} define the pipeline but nothing was synthesized (${looked}); run \`cdk synth\` so the pipeline that deploys can be checked`,
        ),
      ];
    }
    return [
      na(
        SENSOR,
        sources.length > 0
          ? `${sources.join(", ")} exist but no synthesized pipeline matches ${looked}; run \`cdk synth\` to check it`
          : `no pipeline definition matches ${looked}`,
      ),
    ];
  }
  if (model.jobs.length === 0 && model.settings.length === 0) {
    return [na(SENSOR, `${model.files.length} definition file(s) under ${looked} hold no build project`)];
  }

  const ctx = new Context(root, profile, later);
  for (const setting of model.settings) ctx.checkSetting(setting);
  for (const job of model.jobs) ctx.walk(job);
  return ctx.findings(model.jobs.length);
}

/** Non-`.arch` paths a phase after this one produces: code that may not exist yet. */
function laterOutputs(phase?: string): string[] {
  if (!phase) return [];
  const phases = loadGraph().phases;
  const current = phases.find((p) => p.id === phase);
  if (!current) return [];
  return phases
    .filter((p) => p.ordinal > current.ordinal)
    .flatMap((p) => p.produces.map((r) => r.path.replace(/\/$/, "")))
    .filter((p) => !p.startsWith(".arch"));
}

type Kind = "gradle" | "npm-script" | "npx" | "path" | "port" | "placeholder";

interface Problem {
  kind: Kind;
  /** What is missing, stated once: `Gradle task "integrationTest"`. */
  subject: string;
  /** Why it does not resolve. */
  reasons: Set<string>;
  /** Where it was looked for (the Gradle projects), or what was there instead (the declared ports). */
  targets: Set<string>;
  targetLabel: string;
  where: Set<string>;
  builds: Set<string>;
  masked: boolean;
  blocking: boolean;
}

const COUNTED: Kind[] = ["gradle", "npm-script", "npx", "path", "port", "placeholder"];
const NOUN: Record<Kind, string> = {
  gradle: "Gradle task(s)",
  "npm-script": "npm script(s)",
  npx: "npx binar(ies)",
  path: "path(s)",
  port: "port(s)",
  placeholder: "source setting(s)",
};

/** Commands whose arguments are not inputs read from the repository. */
const NOT_INPUTS = new Set([
  "echo", "printf", "mv", "cp", "rm", "mkdir", "touch", "chmod", "chown", "ln", "tar", "unzip",
  "gunzip", "zip", "curl", "wget", "cat", "tee", "grep", "cut", "sed", "awk", "jq", "head",
  "tail", "sort", "uniq", "wc", "xargs", "true", "false", "sleep", "set", "test", "[",
  "export", "source", ".", "date", "env", "which", "command", "eval", "exit",
]);
/** Flags whose value is a file the command reads. */
const FILE_FLAGS = new Set([
  "-f", "--file", "--filename", "--values", "-k", "--kustomize", "--config", "--config-file",
  "--env-file", "--template-file",
]);
/** Flags whose value the command writes. */
const OUTPUT_FLAGS = new Set(["-o", "--output", "--out", "--output-file", "--outdir", "--out-dir"]);
const SCRIPT_EXT = /\.(?:js|mjs|cjs|ts|py|sh|rb|ya?ml|json|tf|sql|feature|jmx|properties)$/;
const LOCAL_PORT = /\b(?:localhost|127\.0\.0\.1|0\.0\.0\.0):(\d{1,5}|\u0001)/g;

class Context {
  private problems = new Map<string, Problem>();
  private checked: Record<Kind, number> = {
    gradle: 0, "npm-script": 0, npx: 0, path: 0, port: 0, placeholder: 0,
  };
  private runtime = 0;
  private deferred = new Map<string, number>();
  private gradle: GradleBuild | null | undefined;
  private portCache: { file: string; port: string }[] | undefined;
  private sourceLines = new Map<string, string[]>();
  private placeholders: RegExp[];

  constructor(
    private root: string,
    private profile: Profile,
    private later: string[],
  ) {
    this.placeholders = profile.pipeline.placeholders.map((p) => new RegExp(p, "i"));
  }

  // -------------------------------------------------------------------------
  // Results
  // -------------------------------------------------------------------------

  findings(jobs: number): SensorFinding[] {
    const out: SensorFinding[] = [];
    for (const p of this.problems.values()) {
      const builds = [...p.builds];
      const where = [...p.where].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
      const reasons = [...p.reasons];
      const targets = [...p.targets];
      const shownBuilds = builds.length > 4 ? [...builds.slice(0, 4), `+${builds.length - 4} more`] : builds;
      const msg =
        `${where.join(", ")}: ${p.subject} ${reasons.join("; ")}` +
        (targets.length ? ` ${p.targetLabel} ${targets.join(", ")}` : "") +
        (builds.length ? ` (${builds.length} build(s): ${shownBuilds.join(", ")})` : "") +
        (p.masked ? " — masked by `|| true`, so the pipeline would never notice" : "");
      out.push(p.blocking ? fail(SENSOR, msg) : warn(SENSOR, msg));
    }
    if (this.deferred.size > 0) {
      const total = [...this.deferred.values()].reduce((a, b) => a + b, 0);
      out.push(
        na(
          SENSOR,
          `${total} reference(s) point into ${[...this.deferred.keys()].sort().join(", ")}, which a later phase produces and which does not exist yet; 09-deploy checks them`,
        ),
      );
    }
    const total = COUNTED.reduce((a, k) => a + this.checked[k], 0);
    const breakdown = COUNTED.filter((k) => this.checked[k] > 0)
      .map((k) => `${this.checked[k]} ${NOUN[k]}`)
      .join(", ");
    const runtime = this.runtime
      ? `; ${this.runtime} not checked (a run-time value, or nothing declared to compare with)`
      : "";
    if (out.some((f) => f.status === "fail")) return out;
    if (total === 0) {
      out.push(na(SENSOR, `${jobs} build(s) read, but they reference nothing in the repository to check${runtime}`));
      return out;
    }
    out.push(pass(SENSOR, `${total} pipeline reference(s) resolve across ${jobs} build(s): ${breakdown}${runtime}`));
    return out;
  }

  private report(
    kind: Kind,
    subject: string,
    reason: string,
    location: string,
    build: string | null,
    masked = false,
    blocking = true,
    target?: string,
    targetLabel = "in",
  ): void {
    const key = `${kind}|${subject}|${blocking}`;
    const p = this.problems.get(key) ?? {
      kind, subject, reasons: new Set<string>(), targets: new Set<string>(), where: new Set<string>(),
      builds: new Set<string>(), masked: false, blocking, targetLabel,
    };
    p.reasons.add(reason);
    if (target) p.targets.add(target);
    p.where.add(location);
    if (build) p.builds.add(build);
    p.masked ||= masked;
    this.problems.set(key, p);
  }

  // -------------------------------------------------------------------------
  // Source stage
  // -------------------------------------------------------------------------

  private seenSettings = new Set<string>();

  checkSetting(s: SourceSetting): void {
    if (s.value === TOKEN) return;
    const id = `${s.key}=${s.value}`;
    if (!this.seenSettings.has(id)) this.checked.placeholder++;
    this.seenSettings.add(id);
    const shown = s.value.split(TOKEN).join("…");
    for (const re of this.placeholders) {
      const hit = re.exec(s.value.split(TOKEN).join(" "));
      if (!hit) continue;
      const location = this.locateText(s.sources, hit[0]) ?? s.definition;
      this.report(
        "placeholder",
        `source setting ${s.key}=${shown}`,
        `is a template placeholder (matches /${re.source}/), not a real value`,
        location,
        s.pipeline,
      );
      return;
    }
  }

  // -------------------------------------------------------------------------
  // Commands
  // -------------------------------------------------------------------------

  walk(job: Job): void {
    const env = { ...job.env };
    let cwd: string | null = "";
    const generated = new Set<string>();
    const located = this.locator(job);
    for (const command of job.commands) {
      const location = located(command);
      for (const seg of splitCommand(command, env)) {
        let words = seg.words;
        let raw = seg.raw;
        // Leading assignments set the environment for the rest of the command.
        while (words.length && /^[A-Za-z_]\w*=/.test(raw[0]!)) {
          const name = raw[0]!.split("=")[0]!;
          env[name] = words[0]!.includes(UNRESOLVED) ? null : words[0]!.slice(name.length + 1);
          words = words.slice(1);
          raw = raw.slice(1);
        }
        if (words.length === 0) continue;
        const exe = words[0]!;
        const name = posix.basename(exe);

        if (name !== "echo" && name !== "printf") this.ports(job, words.join(" "), location, seg.masked);
        this.outputs(words, cwd, generated);

        if (exe.includes(UNRESOLVED)) {
          this.runtime++;
          continue;
        }
        if (name === "cd") {
          const target = words[1] ?? "";
          if (!target || target.includes(UNRESOLVED) || target.startsWith("/") || target.startsWith("~")) {
            if (target.includes(UNRESOLVED)) this.runtime++;
            cwd = null;
            continue;
          }
          if (cwd === null) continue;
          const next = posix.normalize(posix.join(cwd, target));
          if (next.startsWith("..")) {
            cwd = null;
            continue;
          }
          this.path(job, next === "." ? "" : next, location, seg.masked, generated, "directory");
          cwd = next === "." ? "" : next;
          continue;
        }
        if (name === "export") {
          for (let i = 1; i < raw.length; i++) {
            const n = raw[i]!.split("=")[0]!;
            env[n] = raw[i]!.includes("=") && !words[i]!.includes(UNRESOLVED) ? words[i]!.slice(n.length + 1) : null;
          }
          continue;
        }
        if (cwd === null) {
          this.runtime++;
          continue;
        }
        // An executable named by path is itself a reference: `./gradlew`, `scripts/x.sh`.
        if (exe.includes("/") && !exe.startsWith("/")) {
          this.path(job, posix.normalize(posix.join(cwd, exe)), location, seg.masked, generated, "file");
        }
        if (name === "gradlew" || name === "gradle" || name === "gradlew.bat") {
          this.gradleCommand(job, cwd, words, location, seg.masked, generated);
          continue;
        }
        if (name === "npm" || name === "pnpm" || name === "yarn") {
          this.npmCommand(job, cwd, name, words, location, seg.masked, generated);
          continue;
        }
        if (name === "npx") {
          this.npxCommand(job, cwd, words, location, seg.masked, generated);
          continue;
        }
        if (NOT_INPUTS.has(name)) continue;
        this.arguments(job, cwd, words, raw, location, seg.masked, generated);
      }
    }
  }

  /** Remember what a command writes, so a later read of it is not a missing file. */
  private outputs(words: string[], cwd: string | null, generated: Set<string>): void {
    const add = (w: string | undefined) => {
      if (!w || w.includes(UNRESOLVED) || cwd === null) return;
      generated.add(posix.normalize(posix.join(cwd, w)));
    };
    const name = posix.basename(words[0] ?? "");
    for (let i = 0; i < words.length; i++) {
      const w = words[i]!;
      if (w === ">" || w === ">>" || w === "2>") add(words[i + 1]);
      else if (/^\d?>>?[^>&]/.test(w)) add(w.replace(/^\d?>>?/, ""));
      else if (OUTPUT_FLAGS.has(w)) add(words[i + 1]);
      else if (/^--?[\w-]+=/.test(w) && OUTPUT_FLAGS.has(w.split("=")[0]!)) {
        const value = w.slice(w.indexOf("=") + 1);
        add(value.includes("=") ? value.slice(value.lastIndexOf("=") + 1) : value);
      } else if (i > 0 && (name === "mkdir" || name === "touch" || name === "tee") && !w.startsWith("-")) add(w);
    }
  }

  /** Generic arguments: flag values that name a file, and positional paths. */
  private arguments(
    job: Job, cwd: string, words: string[], raw: string[], location: string, masked: boolean,
    generated: Set<string>,
  ): void {
    for (let i = 1; i < words.length; i++) {
      const w = words[i]!;
      // After `--` the words belong to another program — often one inside a container.
      if (w === "--") return;
      let candidate: string | null = null;
      let kind: "file" | "directory" | "path" = "path";
      if (FILE_FLAGS.has(w)) {
        candidate = words[i + 1] ?? null;
        i++;
      } else if (/^--?[\w-]+=/.test(w) && FILE_FLAGS.has(w.split("=")[0]!)) {
        candidate = w.slice(w.indexOf("=") + 1);
      } else if (w.startsWith("-") || w.includes("=") || w.includes("://") || w === "." || w === "..") {
        continue;
      } else if (w.includes("/") && !w.startsWith("/") && !w.startsWith("~")) {
        // Rooted in something the directory has: `k8s/coffeeshop`, not `deploy/ordering`.
        const first = w.split("/")[0]!;
        if (first.includes(UNRESOLVED)) {
          if (raw[i]!.includes("/")) this.runtime++;
          continue;
        }
        const rooted = this.inputRel(job, posix.join(cwd, first));
        if (!this.exists(rooted) && !this.isLaterOutput(rooted)) continue;
        candidate = w;
      } else if (SCRIPT_EXT.test(w)) {
        candidate = w;
        kind = "file";
      }
      if (candidate === null) continue;
      if (candidate.includes(UNRESOLVED)) {
        this.runtime++;
        continue;
      }
      // `.` is the working directory, already checked when the build entered it.
      if (candidate.includes("://") || candidate.startsWith("/") || candidate === "-" || candidate === ".") continue;
      this.path(job, posix.normalize(posix.join(cwd, candidate)), location, masked, generated, kind);
    }
  }

  // -------------------------------------------------------------------------
  // Paths
  // -------------------------------------------------------------------------

  private exists(rel: string): boolean {
    return existsSync(join(this.root, rel || "."));
  }

  private isGenerated(rel: string, generated: Set<string>): boolean {
    const segments = rel.split("/");
    if (segments.some((s) => this.profile.pipeline.generated_dirs.includes(s))) return true;
    return [...generated].some((g) => rel === g || rel.startsWith(`${g}/`));
  }

  /** The later-phase output this path lies under, if that output does not exist yet. */
  private deferrable(rel: string): string | null {
    for (const out of this.later) {
      if ((rel === out || rel.startsWith(`${out}/`)) && !this.exists(out)) return `${out}/`;
    }
    return null;
  }

  private isLaterOutput(rel: string): boolean {
    return this.later.some((out) => rel === out || rel.startsWith(`${out}/`));
  }

  private defer(rel: string): boolean {
    const out = this.deferrable(rel);
    if (!out) return false;
    this.deferred.set(out, (this.deferred.get(out) ?? 0) + 1);
    return true;
  }

  /**
   * Is `rel` there when the job runs? Relative to the job's input: the whole repository
   * for a build on the source, only the producer's declared files for a build on an
   * artifact — which is how a deploy step that `cd`s into a chart the commit stage
   * never packaged gets caught.
   */
  private path(
    job: Job, rel: string, location: string, masked: boolean, generated: Set<string>,
    kind: "file" | "directory" | "path",
  ): "ok" | "missing" | "skipped" {
    if (rel === "" || rel === ".") return "ok";
    const input = job.input;
    const repoRel = this.inputRel(job, rel);
    if (this.isGenerated(rel, generated) || this.isGenerated(repoRel, new Set())) return "skipped";
    if (input.kind === "artifact" && this.producedBy(input, repoRel)) return "skipped";
    this.checked.path++;
    if (!this.exists(repoRel)) {
      if (this.defer(repoRel)) return "skipped";
      this.report("path", `${kind} ${repoRel}`, "does not exist in the repository", location, job.label, masked);
      return "missing";
    }
    if (input.kind === "artifact" && !this.inArtifact(input, repoRel)) {
      const files = this.patterns(input).join(", ") || "nothing";
      this.report(
        "path",
        `${kind} ${repoRel}`,
        `exists in the repository but not in input artifact ${input.name}, which ${input.producer} fills with: ${files}`,
        location,
        job.label,
        masked,
      );
      return "missing";
    }
    return "ok";
  }

  /** A path as the job sees it, as a path in the repository: under the artifact's base directory. */
  private inputRel(job: Job, rel: string): string {
    const input = job.input;
    return input.kind === "artifact" && input.spec.baseDir ? posix.join(input.spec.baseDir, rel) : rel;
  }

  private patterns(input: Extract<Job["input"], { kind: "artifact" }>): string[] {
    return input.spec.files.map((f) => splitExpand(f, input.env));
  }

  /** Under a location the producer writes but the repository does not have: an output. */
  private producedBy(input: Extract<Job["input"], { kind: "artifact" }>, repoRel: string): boolean {
    const base = input.spec.baseDir;
    if (base && (repoRel === base || repoRel.startsWith(`${base}/`)) && !this.exists(base)) return true;
    for (const pattern of this.patterns(input)) {
      const prefix = literalPrefix(pattern);
      if (prefix && (repoRel === prefix || repoRel.startsWith(`${prefix}/`)) && !this.exists(prefix)) return true;
    }
    return false;
  }

  private inArtifact(input: Extract<Job["input"], { kind: "artifact" }>, repoRel: string): boolean {
    const res = this.patterns(input).map((p) => globRegex(input.spec.baseDir ? posix.join(input.spec.baseDir, p) : p));
    const files = isDir(join(this.root, repoRel)) ? listFiles(this.root, repoRel, 2000) : [repoRel];
    return files.some((f) => res.some((re) => re.test(f)));
  }

  // -------------------------------------------------------------------------
  // Gradle
  // -------------------------------------------------------------------------

  private gradleCommand(
    job: Job, cwd: string, words: string[], location: string, masked: boolean, generated: Set<string>,
  ): void {
    let projectDir = cwd;
    const tasks: string[] = [];
    const withValue = new Set([
      "-b", "--build-file", "-c", "--settings-file", "-I", "--init-script", "-g", "--gradle-user-home",
      "--console", "--warning-mode", "--tests", "--priority", "--max-workers",
    ]);
    for (let i = 1; i < words.length; i++) {
      const w = words[i]!;
      if (w === "-p" || w === "--project-dir") {
        const dir = words[++i] ?? "";
        projectDir = dir.includes(UNRESOLVED) ? UNRESOLVED : posix.normalize(posix.join(cwd, dir));
      } else if (w === "-x" || w === "--exclude-task") {
        if (words[i + 1]) tasks.push(words[++i]!);
      } else if (withValue.has(w)) {
        i++;
      } else if (!w.startsWith("-")) {
        tasks.push(w);
      }
    }
    if (projectDir.includes(UNRESOLVED)) {
      this.runtime += tasks.length;
      return;
    }
    if (projectDir === ".") projectDir = "";
    if (projectDir && this.path(job, projectDir, location, masked, generated, "directory") !== "ok") return;

    if (this.gradle === undefined) this.gradle = readGradleBuild(this.root);
    const build = this.gradle;
    if (!build) {
      if (this.later.length > 0) {
        this.deferred.set("the Gradle build", (this.deferred.get("the Gradle build") ?? 0) + tasks.length);
        return;
      }
      for (const t of tasks) {
        this.checked.gradle++;
        this.report("gradle", `Gradle task "${t}"`, "has no Gradle build to run in (no settings.gradle(.kts) or build.gradle(.kts) at the root)", location, job.label, masked);
      }
      return;
    }
    const project = build.projects.find((p) => p.dir === projectDir);
    if (!project) {
      this.checked.gradle += tasks.length;
      this.report(
        "gradle",
        `Gradle project directory ${projectDir}`,
        `is not a project ${build.settingsFile} includes`,
        location,
        job.label,
        masked,
      );
      return;
    }
    for (const task of tasks) {
      if (task.includes(UNRESOLVED)) {
        this.runtime++;
        continue;
      }
      this.checked.gradle++;
      const verdict = resolveTask(build, project, task);
      if (verdict.found) continue;
      const scope = describe(project, verdict.searched);
      if (verdict.unknownPlugins.length > 0) {
        this.report(
          "gradle",
          `Gradle task "${task}"`,
          `is not defined by any build file or known plugin — it may come from ${verdict.unknownPlugins.join(", ")}, which engine/data/gradle-tasks.yaml does not list`,
          location,
          job.label,
          masked,
          false,
          scope,
        );
        continue;
      }
      this.report("gradle", `Gradle task "${task}"`, "is not defined", location, job.label, masked, true, scope);
    }
  }

  // -------------------------------------------------------------------------
  // npm
  // -------------------------------------------------------------------------

  private packageAt(
    job: Job, dir: string, location: string, masked: boolean, generated: Set<string>,
  ): { pkg: { name?: string; scripts?: Record<string, string>; dependencies?: Record<string, string>; devDependencies?: Record<string, string>; bin?: unknown }; file: string } | null {
    const file = dir ? `${dir}/package.json` : "package.json";
    if (this.path(job, file, location, masked, generated, "file") !== "ok") return null;
    const repoRel = this.inputRel(job, file);
    try {
      return { pkg: JSON.parse(readFileSync(join(this.root, repoRel), "utf8")), file: repoRel };
    } catch {
      this.report("path", `file ${repoRel}`, "is not valid JSON", location, job.label, masked);
      return null;
    }
  }

  private npmCommand(
    job: Job, cwd: string, tool: string, words: string[], location: string, masked: boolean,
    generated: Set<string>,
  ): void {
    let dir = cwd;
    const args: string[] = [];
    for (let i = 1; i < words.length; i++) {
      const w = words[i]!;
      if (w === "--") break;
      if (w === "--prefix" || w === "-C" || w === "--dir") {
        const value = words[++i] ?? "";
        if (value.includes(UNRESOLVED)) return void this.runtime++;
        dir = posix.normalize(posix.join(cwd, value));
        continue;
      }
      if (w.startsWith("-")) continue;
      args.push(w);
    }
    if (dir === ".") dir = "";
    const verb = args[0];
    let script: string | undefined;
    if (verb === "run" || verb === "run-script") script = args[1];
    else if (tool === "npm" && (verb === "test" || verb === "t")) script = "test";
    else if (tool === "npm" && (verb === "ci" || verb === "install-ci-test")) {
      const lock = dir ? `${dir}/package-lock.json` : "package-lock.json";
      const shrink = dir ? `${dir}/npm-shrinkwrap.json` : "npm-shrinkwrap.json";
      if (!this.exists(shrink)) this.path(job, lock, location, masked, generated, "file");
      return;
    }
    if (!script) return;
    if (script.includes(UNRESOLVED)) return void this.runtime++;
    const found = this.packageAt(job, dir, location, masked, generated);
    if (!found) return;
    this.checked["npm-script"]++;
    if (found.pkg.scripts?.[script] !== undefined) return;
    const have = Object.keys(found.pkg.scripts ?? {}).sort().join(", ") || "none";
    this.report("npm-script", `npm script "${script}"`, `is not in ${found.file} (it has: ${have})`, location, job.label, masked);
  }

  private npxCommand(
    job: Job, cwd: string, words: string[], location: string, masked: boolean, generated: Set<string>,
  ): void {
    let bin: string | undefined;
    for (let i = 1; i < words.length; i++) {
      const w = words[i]!;
      // `npx -p pkg cmd` names the package explicitly: a deliberate, visible fetch.
      if (w === "-p" || w === "--package" || w.startsWith("--package=")) return;
      if (w === "--") continue;
      if (w.startsWith("-")) continue;
      bin = w;
      break;
    }
    if (!bin) return;
    if (bin.includes(UNRESOLVED)) return void this.runtime++;
    if (bin.includes("/") || bin.includes("@")) return; // a package spec, not a local binary
    const dir = cwd;
    const found = this.packageAt(job, dir, location, masked, generated);
    if (!found) return;
    this.checked.npx++;
    const pkgDir = posix.dirname(found.file) === "." ? "" : posix.dirname(found.file);
    if (this.binaries(pkgDir, found.pkg).has(bin)) return;
    const lock = pkgDir ? `${pkgDir}/package-lock.json` : "package-lock.json";
    this.report(
      "npx",
      `npx binary "${bin}"`,
      `is provided by no package in ${this.exists(lock) ? lock : found.file}, so npx would fetch an unpinned copy at run time or fail`,
      location,
      job.label,
      masked,
    );
  }

  private binaries(pkgDir: string, pkg: { name?: string; bin?: unknown; dependencies?: Record<string, string>; devDependencies?: Record<string, string> }): Set<string> {
    const bins = new Set<string>();
    const add = (name: string | undefined, bin: unknown) => {
      if (typeof bin === "string" && name) bins.add(name.split("/").pop()!);
      else if (bin && typeof bin === "object") Object.keys(bin).forEach((b) => bins.add(b));
    };
    add(pkg.name, pkg.bin);
    const lockFile = join(this.root, pkgDir, "package-lock.json");
    if (existsSync(lockFile)) {
      try {
        const lock = JSON.parse(readFileSync(lockFile, "utf8")) as {
          packages?: Record<string, { name?: string; bin?: unknown }>;
        };
        for (const [key, entry] of Object.entries(lock.packages ?? {})) {
          const name = entry.name ?? key.split("node_modules/").pop();
          add(name, entry.bin);
        }
      } catch {
        // an unreadable lockfile leaves only the declared names below
      }
    } else {
      // No lockfile: a declared dependency whose name is the binary is the best evidence.
      for (const name of Object.keys({ ...pkg.dependencies, ...pkg.devDependencies })) bins.add(name.split("/").pop()!);
    }
    // Not node_modules/.bin: CI starts from the lockfile, not from this checkout.
    return bins;
  }

  // -------------------------------------------------------------------------
  // Ports
  // -------------------------------------------------------------------------

  private declaredPorts(): { file: string; port: string }[] {
    if (this.portCache) return this.portCache;
    const out: { file: string; port: string }[] = [];
    for (const src of this.profile.pipeline.ports) {
      for (const file of expandGlob(this.root, src.glob)) {
        let text: string;
        try {
          text = readFileSync(join(this.root, file), "utf8");
        } catch {
          continue;
        }
        if (src.kind === "yaml") {
          try {
            const doc = parse(text) as Record<string, unknown>;
            for (const key of src.keys ?? []) {
              const v = key.split(".").reduce<unknown>((acc, k) => (acc as Record<string, unknown>)?.[k], doc);
              if (typeof v === "number" || (typeof v === "string" && /^\d+$/.test(v))) out.push({ file, port: String(v) });
            }
          } catch {
            // unreadable YAML declares nothing
          }
          continue;
        }
        if (!src.pattern) continue;
        for (const m of text.matchAll(new RegExp(src.pattern, "gm"))) out.push({ file, port: m[1]! });
      }
    }
    this.portCache = out;
    return out;
  }

  /**
   * A `localhost` port must be one the workload declares. "The workload" is the one an
   * environment value of this build names — `SERVICE_NAME=ordering-service` scopes the
   * check to declarations under a `ordering-service` directory — or, when none does,
   * any workload in the repository.
   */
  private ports(job: Job, text: string, location: string, masked: boolean): void {
    for (const m of text.matchAll(LOCAL_PORT)) {
      const port = m[1]!;
      if (port === UNRESOLVED) {
        this.runtime++;
        continue;
      }
      const declared = this.declaredPorts();
      if (this.profile.pipeline.ports.length === 0) {
        this.runtime++;
        continue;
      }
      if (declared.length === 0) {
        const root = this.profile.pipeline.ports.map((p) => p.glob.split("/")[0]!).find((r) => this.deferrable(r));
        if (root) this.deferred.set(`${root}/`, (this.deferred.get(`${root}/`) ?? 0) + 1);
        else this.runtime++;
        continue;
      }
      this.checked.port++;
      const names = Object.values(job.env).filter((v): v is string => !!v && v.length > 2 && !v.includes("/"));
      const scoped = declared.filter((d) => d.file.split("/").some((s) => names.includes(s)));
      const allowed = scoped.length > 0 ? scoped : declared;
      if (allowed.some((d) => d.port === port)) continue;
      const owner = scoped.length > 0 ? "the workload its build deploys" : "any workload in the repository";
      for (const d of allowed) {
        this.report(
          "port", `port localhost:${port}`, `is not a port ${owner} declares`, location, job.label, masked,
          true, `${d.port} in ${d.file}`, "— declared:",
        );
      }
    }
  }

  // -------------------------------------------------------------------------
  // Locations
  // -------------------------------------------------------------------------

  private lines(file: string): string[] {
    let lines = this.sourceLines.get(file);
    if (!lines) {
      try {
        lines = readFileSync(join(this.root, file), "utf8").split("\n");
      } catch {
        lines = [];
      }
      this.sourceLines.set(file, lines);
    }
    return lines;
  }

  private locateText(sources: string[], text: string): string | null {
    for (const file of sources) {
      const idx = this.lines(file).findIndex((l) => l.includes(text));
      if (idx >= 0) return `${file}:${idx + 1}`;
    }
    return null;
  }

  /**
   * A command's `file:line` in the hand-written source it came from. The same command
   * often appears in several projects (`cd frontend`, `npm ci`), so each is placed
   * near the lines this project's unambiguous commands landed on.
   */
  private locator(job: Job): (command: string) => string {
    if (job.lines) {
      return (command) => {
        const l = job.lines!.get(command)?.[0];
        return l ? `${job.definition}:${l}` : job.definition;
      };
    }
    const candidates = new Map<string, { file: string; line: number }[]>();
    for (const command of job.commands) {
      const fragments = command.split(TOKEN).filter((f) => f.length > 0);
      const hits: { file: string; line: number }[] = [];
      for (const file of job.sources) {
        this.lines(file).forEach((line, i) => {
          let at = 0;
          for (const f of fragments) {
            const found = line.indexOf(f, at);
            if (found < 0) return;
            at = found + f.length;
          }
          if (fragments.length > 0) hits.push({ file, line: i + 1 });
        });
      }
      candidates.set(command, hits);
    }
    const anchors = [...candidates.values()].filter((h) => h.length === 1).map((h) => h[0]!.line).sort((a, b) => a - b);
    const anchor = anchors.length ? anchors[Math.floor(anchors.length / 2)]! : 0;
    return (command) => {
      const hits = candidates.get(command) ?? [];
      if (hits.length === 0) return `${job.definition} (${job.label})`;
      const best = hits.reduce((a, b) => (Math.abs(b.line - anchor) < Math.abs(a.line - anchor) ? b : a));
      return `${best.file}:${best.line}`;
    };
  }
}

function describe(project: GradleProject, searched: GradleProject[]): string {
  const name = (p: GradleProject) => (p.dir ? p.dir : "the root project");
  if (searched.length <= 1) return name(searched[0] ?? project);
  return `${name(project)} or any project below it`;
}

function splitExpand(pattern: string, env: Record<string, string | null>): string {
  return pattern.replace(/\$\{?([A-Za-z_]\w*)\}?/g, (m, n: string) => env[n] ?? m);
}

function literalPrefix(pattern: string): string {
  const cut = pattern.search(/[*?[]/);
  const head = cut < 0 ? pattern : pattern.slice(0, cut);
  return head.replace(/\/[^/]*$/, "").replace(/\/$/, "");
}

/** CodeBuild artifact globs: `**` crosses directories, `*` does not. */
function globRegex(pattern: string): RegExp {
  let re = "";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!;
    if (c === "*" && pattern[i + 1] === "*") {
      if (pattern[i + 2] === "/") {
        re += "(?:.*/)?";
        i += 2;
      } else {
        re += ".*";
        i += 1;
      }
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += escapeRe(c);
  }
  return new RegExp(`^${re}$`);
}

function listFiles(root: string, rel: string, cap: number, acc: string[] = []): string[] {
  if (acc.length >= cap) return acc;
  const abs = join(root, rel);
  if (!isDir(abs)) {
    acc.push(rel);
    return acc;
  }
  for (const name of readdirSync(abs).sort()) {
    listFiles(root, `${rel}/${name}`, cap, acc);
    if (acc.length >= cap) break;
  }
  return acc;
}
