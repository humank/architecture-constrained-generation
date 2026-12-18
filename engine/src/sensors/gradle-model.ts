import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { engineDir } from "../paths.ts";

/**
 * Which tasks each Gradle project has, read from the build files.
 *
 * Not `./gradlew tasks --all`. That is the authoritative answer, but a cold Gradle run
 * takes tens of seconds, needs a JDK and the network, and this runs on every gate and
 * in every test. Reading the files gets the tasks of the plugins in
 * `data/gradle-tasks.yaml` plus every task the build registers itself; a project that
 * applies a plugin the catalogue does not know is flagged, so the caller can downgrade
 * "not found" to "cannot tell" instead of accusing it.
 */

export interface GradleProject {
  /** Gradle path: ":" for the root, ":services:ordering-service" for a subproject. */
  path: string;
  /** Repo-relative directory; "" for the root. */
  dir: string;
  tasks: Set<string>;
  /** Applied plugins the catalogue does not list. */
  unknownPlugins: string[];
}

export interface GradleBuild {
  settingsFile: string;
  projects: GradleProject[];
}

interface Catalogue {
  always: string[];
  plugins: Record<string, string[] | { extends?: string[]; tasks?: string[] }>;
  kotlin_shorthand: string;
}

let catalogueCache: Catalogue | null = null;
function catalogue(): Catalogue {
  if (!catalogueCache) {
    catalogueCache = parse(readFileSync(join(engineDir(), "../data/gradle-tasks.yaml"), "utf8")) as Catalogue;
  }
  return catalogueCache;
}

function pluginTasks(id: string, seen = new Set<string>()): string[] | null {
  const entry = catalogue().plugins[id];
  if (entry === undefined) return null;
  if (seen.has(id)) return [];
  seen.add(id);
  if (Array.isArray(entry)) return entry;
  const inherited = (entry.extends ?? []).flatMap((p) => pluginTasks(p, seen) ?? []);
  return [...inherited, ...(entry.tasks ?? [])];
}

const SETTINGS = ["settings.gradle.kts", "settings.gradle"];
const BUILD = ["build.gradle.kts", "build.gradle"];

function firstExisting(root: string, dir: string, names: string[]): string | null {
  for (const name of names) {
    const rel = dir ? `${dir}/${name}` : name;
    if (existsSync(join(root, rel))) return rel;
  }
  return null;
}

/** Line and block comments out, so a commented-out plugin is not applied. */
function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'])\/\/.*$/gm, "$1");
}

/** The bodies of every `name { ... }` block at any depth. */
function blocks(text: string, name: string): string[] {
  const out: string[] = [];
  const re = new RegExp(`\\b${name}\\s*\\{`, "g");
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    let depth = 1;
    let i = m.index + m[0].length;
    const start = i;
    for (; i < text.length && depth > 0; i++) {
      if (text[i] === "{") depth++;
      else if (text[i] === "}") depth--;
    }
    out.push(text.slice(start, i - 1));
  }
  return out;
}

/** The text with every `name { ... }` block removed. */
function without(text: string, names: string[]): string {
  let out = text;
  for (const name of names) {
    for (const body of blocks(out, name)) out = out.replace(body, "");
  }
  return out;
}

interface Applied {
  plugins: string[];
  unknown: string[];
  tasks: string[];
}

/** What a piece of build script applies and registers. */
function scan(text: string, withPluginsBlock: boolean): Applied {
  const plugins: string[] = [];
  const unknown: string[] = [];
  if (withPluginsBlock) {
    for (const body of blocks(text, "plugins")) {
      for (const rawLine of body.split("\n")) {
        const line = rawLine.trim();
        if (!line || /\bapply\s*\(?\s*false\b/.test(line)) continue;
        const id = /^id\s*\(?\s*["']([^"']+)["']/.exec(line)?.[1];
        const kotlin = /^kotlin\s*\(\s*["']([^"']+)["']/.exec(line)?.[1];
        const core = /^`?([a-z][\w-]*)`?$/.exec(line)?.[1];
        if (id) plugins.push(id);
        else if (kotlin) plugins.push(`${catalogue().kotlin_shorthand}.${kotlin}`);
        else if (core) plugins.push(core);
        else if (/^alias\s*\(/.test(line)) unknown.push(line);
      }
    }
  }
  const applyRe =
    /\b(?:apply\s*\(\s*plugin\s*=\s*|apply\s+plugin\s*:\s*|(?:plugins|pluginManager)\.apply\s*\(\s*)["']([^"']+)["']/g;
  for (const m of text.matchAll(applyRe)) plugins.push(m[1]!);

  const tasks: string[] = [];
  const taskRes = [
    /\bregister\s*(?:<[^>]*>)?\s*\(\s*["']([\w.-]+)["']/g,
    /\btasks\.create\s*(?:<[^>]*>)?\s*\(\s*["']([\w.-]+)["']/g,
    /\btask\s*\(\s*["']([\w.-]+)["']/g,
    /^\s*task\s+([A-Za-z_]\w*)\b/gm,
    /\bval\s+(\w+)\s+by\s+(?:tasks\.)?(?:registering|creating)\b/g,
  ];
  for (const re of taskRes) for (const m of text.matchAll(re)) tasks.push(m[1]!);
  return { plugins, unknown, tasks };
}

function tasksFor(applied: Applied[]): { tasks: Set<string>; unknown: string[] } {
  const tasks = new Set<string>(catalogue().always);
  const unknown: string[] = [];
  for (const a of applied) {
    for (const p of a.plugins) {
      const t = pluginTasks(p);
      if (t) t.forEach((x) => tasks.add(x));
      else unknown.push(p);
    }
    unknown.push(...a.unknown);
    a.tasks.forEach((x) => tasks.add(x));
  }
  return { tasks, unknown: [...new Set(unknown)] };
}

/** The build rooted at the repository, or null when there is no Gradle build there. */
export function readGradleBuild(root: string): GradleBuild | null {
  const settingsFile = firstExisting(root, "", SETTINGS);
  const rootBuild = firstExisting(root, "", BUILD);
  if (!settingsFile && !rootBuild) return null;

  const settings = settingsFile ? stripComments(readFileSync(join(root, settingsFile), "utf8")) : "";
  const included = new Set<string>();
  for (const m of settings.matchAll(/\binclude\s*\(?([^)\n]*)\)?/g)) {
    for (const s of m[1]!.matchAll(/["']([^"']+)["']/g)) included.add(s[1]!.replace(/^:/, ""));
  }

  const rootText = rootBuild ? stripComments(readFileSync(join(root, rootBuild), "utf8")) : "";
  const toSubprojects = [...blocks(rootText, "subprojects"), ...blocks(rootText, "allprojects")].map((b) =>
    scan(b, false),
  );
  const toAll = blocks(rootText, "allprojects").map((b) => scan(b, false));
  const rootOwn = scan(without(rootText, ["subprojects", "allprojects"]), true);

  const rootTasks = tasksFor([rootOwn, ...toAll]);
  const projects: GradleProject[] = [
    { path: ":", dir: "", tasks: rootTasks.tasks, unknownPlugins: rootTasks.unknown },
  ];
  for (const path of [...included].sort()) {
    const dir = path.split(":").join("/");
    const buildFile = firstExisting(root, dir, BUILD);
    const own = buildFile ? scan(stripComments(readFileSync(join(root, buildFile), "utf8")), true) : null;
    const { tasks, unknown } = tasksFor([...toSubprojects, ...(own ? [own] : [])]);
    projects.push({ path: `:${path}`, dir, tasks, unknownPlugins: unknown });
  }
  return { settingsFile: settingsFile ?? rootBuild!, projects };
}

/** Gradle's camel-case abbreviation: `iT` and `intTest` both select `integrationTest`. */
function abbreviates(ref: string, task: string): boolean {
  const parts = (s: string) => s.split(/(?=[A-Z])/);
  const r = parts(ref);
  const t = parts(task);
  if (r.length > t.length) return false;
  return r.every((p, i) => t[i]!.toLowerCase().startsWith(p.toLowerCase()));
}

export type TaskVerdict =
  | { found: true }
  | { found: false; unknownPlugins: string[]; searched: GradleProject[] };

/**
 * Does `task`, run from `project`, select anything? A bare name runs in the project
 * and every project below it, so it exists if any of them has it.
 */
export function resolveTask(build: GradleBuild, project: GradleProject, task: string): TaskVerdict {
  let name = task;
  let scope: GradleProject[];
  if (task.includes(":")) {
    const cut = task.lastIndexOf(":");
    name = task.slice(cut + 1);
    const prefix = task.slice(0, cut);
    // `:build` is the root project's task, whichever project Gradle was started in:
    // absoluteness belongs to the reference, not to what is left once the name is cut.
    const path = task.startsWith(":")
      ? prefix || ":"
      : `${project.path === ":" ? "" : project.path}:${prefix}`;
    scope = build.projects.filter((p) => p.path === path);
  } else {
    const below = project.path === ":" ? ":" : `${project.path}:`;
    scope = build.projects.filter((p) => p === project || p.path.startsWith(below));
  }
  for (const p of scope) {
    if (p.tasks.has(name)) return { found: true };
    const matches = [...p.tasks].filter((t) => abbreviates(name, t));
    if (matches.length === 1) return { found: true };
  }
  return { found: false, unknownPlugins: [...new Set(scope.flatMap((p) => p.unknownPlugins))], searched: scope };
}
