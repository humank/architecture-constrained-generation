import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { LineCounter, isMap, isScalar, isSeq, parse, parseDocument } from "yaml";
import type { PipelineDefinition } from "../profile.ts";

/**
 * The pipeline as the sensor sees it: a list of build jobs, each a sequence of shell
 * commands with an environment and a view of the files it runs on.
 *
 * Read from what the CI service actually executes, not from a description of it. For
 * CDK that is the synthesized CloudFormation, where `services/$SERVICE_NAME` has
 * already become four projects with four environments; reading the TypeScript instead
 * would mean evaluating it.
 */

/** Stands for a value only the deploy-time service knows: an account id, a bucket name. */
export const TOKEN = "@@TOKEN@@";
/** Marks the unresolved part of an expanded shell word. */
export const UNRESOLVED = "\u0001";

export interface Job {
  /** The CodeBuild project name, or the buildspec file. */
  label: string;
  /** Repo-relative file the commands were read from. */
  definition: string;
  /** Commands in execution order (install, pre_build, build, post_build). */
  commands: string[];
  /** Environment. `null` is a value decided at deploy time. */
  env: Record<string, string | null>;
  /** What is on disk when the job starts. */
  input: InputView;
  /** What the job hands on, if anything. */
  output: ArtifactSpec | null;
  /** Hand-written files to search for a command's line. */
  sources: string[];
  /** Known lines, for definitions that are themselves hand-written. */
  lines?: Map<string, number[]>;
}

export interface ArtifactSpec {
  baseDir: string | null;
  files: string[];
}

export type InputView =
  | { kind: "repo" }
  | {
      kind: "artifact";
      name: string;
      producer: string;
      spec: ArtifactSpec;
      /** The producer's environment, for expanding its file patterns. */
      env: Record<string, string | null>;
    };

/** A value a pipeline's source stage was configured with: a repository, a connection. */
export interface SourceSetting {
  pipeline: string;
  key: string;
  value: string;
  definition: string;
  sources: string[];
}

export interface PipelineModel {
  /** Definition files that exist. */
  files: string[];
  jobs: Job[];
  settings: SourceSetting[];
}

const PHASE_ORDER = ["install", "pre_build", "build", "post_build"];

/** Expand a repo-relative glob in which `*` matches within one segment. */
export function expandGlob(root: string, pattern: string): string[] {
  const segments = pattern.split("/").filter(Boolean);
  let current = [""];
  for (const segment of segments) {
    const next: string[] = [];
    const wild = segment.includes("*");
    const re = wild ? new RegExp(`^${segment.split("*").map(escapeRe).join("[^/]*")}$`) : null;
    for (const base of current) {
      const abs = join(root, base);
      if (!wild) {
        if (existsSync(join(abs, segment))) next.push(base ? `${base}/${segment}` : segment);
        continue;
      }
      if (!isDir(abs)) continue;
      for (const name of readdirSync(abs).sort()) {
        if (re!.test(name)) next.push(base ? `${base}/${name}` : name);
      }
    }
    current = next;
  }
  return current.filter((p) => p !== "");
}

export function isDir(abs: string): boolean {
  try {
    return statSync(abs).isDirectory();
  } catch {
    return false;
  }
}

export function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function readPipeline(root: string, definitions: PipelineDefinition[]): PipelineModel {
  const model: PipelineModel = { files: [], jobs: [], settings: [] };
  for (const def of definitions) {
    const sources = (def.source ?? []).flatMap((g) => expandGlob(root, g));
    for (const file of expandGlob(root, def.glob)) {
      model.files.push(file);
      if (def.kind === "cloudformation") readTemplate(root, file, sources, model);
      else readBuildspecFile(root, file, model);
    }
  }
  return model;
}

/** Source files a cloudformation definition was written from, for the "never synthesized" case. */
export function definitionSources(root: string, definitions: PipelineDefinition[]): string[] {
  return definitions.flatMap((d) => (d.source ?? []).flatMap((g) => expandGlob(root, g)));
}

// ---------------------------------------------------------------------------
// CloudFormation
// ---------------------------------------------------------------------------

/** A CloudFormation value with every intrinsic replaced by TOKEN. */
function flatten(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (value && typeof value === "object" && "Fn::Join" in value) {
    const [sep, parts] = (value as { "Fn::Join": [string, unknown[]] })["Fn::Join"];
    if (!Array.isArray(parts)) return TOKEN;
    return parts.map((p) => (typeof p === "string" ? p : TOKEN)).join(sep ?? "");
  }
  return null;
}

interface Project {
  label: string;
  commands: string[];
  env: Record<string, string | null>;
  output: ArtifactSpec | null;
}

function readTemplate(root: string, file: string, sources: string[], model: PipelineModel): void {
  let doc: { Resources?: Record<string, { Type?: string; Properties?: Record<string, unknown> }> };
  try {
    doc = JSON.parse(readFileSync(join(root, file), "utf8"));
  } catch {
    return;
  }
  const resources = doc.Resources ?? {};
  const projects = new Map<string, Project>();
  for (const [id, res] of Object.entries(resources)) {
    if (res.Type !== "AWS::CodeBuild::Project") continue;
    const props = res.Properties ?? {};
    const source = (props.Source ?? {}) as { BuildSpec?: unknown };
    const raw = flatten(source.BuildSpec);
    let spec: Buildspec | null = null;
    if (raw) {
      try {
        spec = JSON.parse(raw) as Buildspec;
      } catch {
        try {
          spec = parse(raw) as Buildspec;
        } catch {
          spec = null;
        }
      }
    }
    const env: Record<string, string | null> = {};
    const vars = ((props.Environment as { EnvironmentVariables?: unknown[] })?.EnvironmentVariables ?? []) as {
      Name: string;
      Value: unknown;
    }[];
    for (const v of vars) {
      const flat = flatten(v.Value);
      env[v.Name] = flat == null || flat.includes(TOKEN) ? null : flat;
    }
    // The project's variables win over the buildspec's `env.variables`: CodeBuild
    // gives project-level values precedence over the ones the buildspec declares.
    for (const [k, v] of Object.entries(buildspecEnv(spec))) if (!(k in env)) env[k] = v;
    projects.set(id, {
      label: typeof props.Name === "string" ? props.Name : id,
      commands: buildspecCommands(spec),
      env,
      output: buildspecArtifacts(spec),
    });
  }

  const used = new Set<string>();
  for (const [id, res] of Object.entries(resources)) {
    if (res.Type !== "AWS::CodePipeline::Pipeline") continue;
    const props = res.Properties ?? {};
    const pipeline = typeof props.Name === "string" ? props.Name : id;
    // Artifact name → who fills it. Names are scoped to one pipeline.
    const producers = new Map<string, { kind: "source" } | { kind: "build"; project: Project }>();
    const stages = (props.Stages ?? []) as {
      Actions?: {
        ActionTypeId?: { Category?: string; Provider?: string };
        Configuration?: Record<string, unknown>;
        InputArtifacts?: { Name: string }[];
        OutputArtifacts?: { Name: string }[];
      }[];
    }[];
    for (const stage of stages) {
      for (const action of stage.Actions ?? []) {
        const category = action.ActionTypeId?.Category;
        const config = action.Configuration ?? {};
        if (category === "Source") {
          for (const [key, value] of Object.entries(config)) {
            const flat = flatten(value);
            if (flat) model.settings.push({ pipeline, key, value: flat, definition: file, sources });
          }
          for (const out of action.OutputArtifacts ?? []) producers.set(out.Name, { kind: "source" });
          continue;
        }
        if (action.ActionTypeId?.Provider !== "CodeBuild") continue;
        const ref = (config.ProjectName as { Ref?: string } | undefined)?.Ref;
        const project = ref ? projects.get(ref) : undefined;
        if (!project) continue;
        used.add(ref!);
        const inputName = action.InputArtifacts?.[0]?.Name;
        const producer = inputName ? producers.get(inputName) : undefined;
        let input: InputView = { kind: "repo" };
        if (producer?.kind === "build") {
          input = {
            kind: "artifact",
            name: inputName!,
            producer: producer.project.label,
            spec: producer.project.output ?? { baseDir: null, files: [] },
            env: producer.project.env,
          };
        }
        model.jobs.push({ ...projectJob(project, file, sources), input });
        for (const out of action.OutputArtifacts ?? []) producers.set(out.Name, { kind: "build", project });
      }
    }
  }
  // A project no pipeline runs is still a definition someone can start by hand.
  for (const [id, project] of projects) {
    if (!used.has(id)) model.jobs.push({ ...projectJob(project, file, sources), input: { kind: "repo" } });
  }
}

function projectJob(project: Project, file: string, sources: string[]): Omit<Job, "input"> {
  return {
    label: project.label,
    definition: file,
    commands: project.commands,
    env: project.env,
    output: project.output,
    sources,
  };
}

// ---------------------------------------------------------------------------
// buildspec
// ---------------------------------------------------------------------------

interface Buildspec {
  env?: { variables?: Record<string, unknown> };
  phases?: Record<string, { commands?: unknown[] }>;
  artifacts?: { files?: unknown; "base-directory"?: unknown };
}

function buildspecCommands(spec: Buildspec | null): string[] {
  const phases = spec?.phases ?? {};
  const names = Object.keys(phases).sort(
    (a, b) => (PHASE_ORDER.indexOf(a) + 1 || 99) - (PHASE_ORDER.indexOf(b) + 1 || 99),
  );
  return names.flatMap((n) => (phases[n]?.commands ?? []).filter((c): c is string => typeof c === "string"));
}

function buildspecEnv(spec: Buildspec | null): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  for (const [k, v] of Object.entries(spec?.env?.variables ?? {})) {
    out[k] = typeof v === "string" || typeof v === "number" ? String(v) : null;
  }
  return out;
}

function buildspecArtifacts(spec: Buildspec | null): ArtifactSpec | null {
  const art = spec?.artifacts;
  if (!art) return null;
  const files = Array.isArray(art.files) ? art.files.filter((f): f is string => typeof f === "string") : [];
  const base = typeof art["base-directory"] === "string" ? art["base-directory"] : null;
  return { baseDir: base, files };
}

function readBuildspecFile(root: string, file: string, model: PipelineModel): void {
  const text = readFileSync(join(root, file), "utf8");
  let spec: Buildspec;
  const lines = new Map<string, number[]>();
  try {
    const counter = new LineCounter();
    const doc = parseDocument(text, { lineCounter: counter });
    spec = doc.toJSON() as Buildspec;
    const phases = doc.get("phases");
    if (isMap(phases)) {
      for (const item of phases.items) {
        const commands = isMap(item.value) ? item.value.get("commands", true) : null;
        if (!isSeq(commands)) continue;
        for (const node of commands.items) {
          if (!isScalar(node) || typeof node.value !== "string" || !node.range) continue;
          const line = counter.linePos(node.range[0]).line;
          lines.set(node.value, [...(lines.get(node.value) ?? []), line]);
        }
      }
    }
  } catch {
    return;
  }
  model.jobs.push({
    label: file,
    definition: file,
    commands: buildspecCommands(spec),
    env: buildspecEnv(spec),
    input: { kind: "repo" },
    output: buildspecArtifacts(spec),
    sources: [file],
    lines,
  });
}

// ---------------------------------------------------------------------------
// Shell
// ---------------------------------------------------------------------------

export interface Segment {
  /** Expanded words. A word containing UNRESOLVED depends on a run-time value. */
  words: string[];
  /** The same words before expansion. */
  raw: string[];
  /** Followed by `|| true`: a failure here is swallowed. */
  masked: boolean;
}

/**
 * Split one command into simple commands and expand their words.
 *
 * Deliberately small: quotes, `$VAR`, `${VAR}`, `$(...)`, backticks, and the four
 * list operators. Anything it cannot expand becomes UNRESOLVED, and a reference
 * containing it is counted as decided at run time rather than guessed at.
 */
export function splitCommand(command: string, env: Record<string, string | null>): Segment[] {
  const pieces: { text: string; op: string | null }[] = [];
  let buf = "";
  let quote: "'" | '"' | null = null;
  let depth = 0;
  let tick = false;
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    const two = command.slice(i, i + 2);
    if (quote === "'") {
      if (c === "'") quote = null;
      buf += c;
      continue;
    }
    if (c === "\\" && i + 1 < command.length) {
      buf += c + command[i + 1];
      i++;
      continue;
    }
    if (c === "`") tick = !tick;
    if (two === "$(") depth++;
    else if (c === ")" && depth > 0) depth--;
    if (!tick && depth === 0) {
      if (quote === '"') {
        if (c === '"') quote = null;
      } else if (c === "'" || c === '"') {
        quote = c;
      } else if (two === "&&" || two === "||") {
        pieces.push({ text: buf, op: two });
        buf = "";
        i++;
        continue;
      } else if (c === ";" || c === "|") {
        pieces.push({ text: buf, op: c });
        buf = "";
        continue;
      }
    }
    buf += c;
  }
  pieces.push({ text: buf, op: null });

  const segments: Segment[] = [];
  for (let i = 0; i < pieces.length; i++) {
    const raw = words(pieces[i]!.text);
    if (raw.length === 0) continue;
    // Swallowed when a later `||` in the same list runs only `true` or `:`.
    let masked = false;
    for (let j = i; j < pieces.length - 1; j++) {
      if (pieces[j]!.op === ";") break;
      if (pieces[j]!.op === "||" && /^\s*(true|:)\s*$/.test(pieces[j + 1]!.text)) masked = true;
    }
    segments.push({ raw, words: raw.map((w) => expand(w, env)), masked });
  }
  return segments;
}

/** Split into words, keeping quotes for `expand` to interpret. */
function words(text: string): string[] {
  const out: string[] = [];
  let buf = "";
  let quote: "'" | '"' | null = null;
  let depth = 0;
  let tick = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quote === "'") {
      if (c === "'") quote = null;
      buf += c;
      continue;
    }
    if (c === "\\" && i + 1 < text.length) {
      buf += c + text[i + 1];
      i++;
      continue;
    }
    if (c === "`") tick = !tick;
    if (text.slice(i, i + 2) === "$(") depth++;
    else if (c === ")" && depth > 0) depth--;
    if (!tick && depth === 0) {
      if (quote === '"') {
        if (c === '"') quote = null;
      } else if (c === "'" || c === '"') {
        quote = c;
      } else if (/\s/.test(c)) {
        if (buf) out.push(buf);
        buf = "";
        continue;
      }
    }
    buf += c;
  }
  if (buf) out.push(buf);
  return out;
}

/** Expand one word: strip quotes, substitute what the environment knows. */
export function expand(word: string, env: Record<string, string | null>): string {
  let out = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < word.length; i++) {
    const c = word[i]!;
    if (quote === "'") {
      if (c === "'") quote = null;
      else out += c;
      continue;
    }
    if (c === "\\" && i + 1 < word.length) {
      out += word[i + 1];
      i++;
      continue;
    }
    if (c === "'" && quote === null) {
      quote = "'";
      continue;
    }
    if (c === '"') {
      quote = quote === '"' ? null : '"';
      continue;
    }
    if (c === "`") {
      const end = word.indexOf("`", i + 1);
      out += UNRESOLVED;
      i = end < 0 ? word.length : end;
      continue;
    }
    if (c === "$") {
      if (word[i + 1] === "(") {
        let depth = 1;
        let j = i + 2;
        for (; j < word.length && depth > 0; j++) {
          if (word[j] === "(") depth++;
          else if (word[j] === ")") depth--;
        }
        out += UNRESOLVED;
        i = j - 1;
        continue;
      }
      if (word[i + 1] === "{") {
        const end = word.indexOf("}", i + 2);
        const inner = word.slice(i + 2, end < 0 ? word.length : end);
        out += /^[A-Za-z_]\w*$/.test(inner) ? lookup(inner, env) : UNRESOLVED;
        i = end < 0 ? word.length : end;
        continue;
      }
      const name = /^[A-Za-z_]\w*/.exec(word.slice(i + 1))?.[0];
      if (name) {
        out += lookup(name, env);
        i += name.length;
        continue;
      }
    }
    out += c;
  }
  return out.split(TOKEN).join(UNRESOLVED);
}

function lookup(name: string, env: Record<string, string | null>): string {
  const value = env[name];
  return typeof value === "string" ? value : UNRESOLVED;
}
