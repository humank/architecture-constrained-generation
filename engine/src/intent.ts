import { existsSync, lstatSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { orderedPhases, phaseById } from "./graph.ts";
import { loadState } from "./state.ts";
import { repoRoot, statePath } from "./paths.ts";
import { allPaths } from "./applicability.ts";
import type { Intent } from "./types.ts";

/** Paths only the engine may write, whatever phase is running. */
const ENGINE_OWNED = [
  ".arch/acg-state.yaml",
  ".arch/audit/",
  ".arch/quality-reports/",
];

/** Every phase contributes to the glossary and may draft its own assessment answers. */
const ALWAYS_ALLOWED = [".arch/glossary.yaml", ".arch/assessment-"];

export function intentFor(phaseId: string, scope?: string, root = repoRoot()): Intent {
  const def = phaseById(phaseId);
  // Write isolation ignores applicability: a phase that does not produce `frontend/`
  // in this project still must not write another phase's artifacts.
  const minePaths = allPaths(def.produces);
  const contributed = allPaths(def.also_writes);
  const mine = new Set([...minePaths, ...contributed].map(norm));
  const others: string[] = [];
  for (const p of orderedPhases(scope ?? loadState(root).scope)) {
    if (p.id === phaseId) continue;
    for (const produced of allPaths(p.produces)) {
      const n = norm(produced);
      if (!mine.has(n)) others.push(n);
    }
  }
  return {
    phase: phaseId,
    allowed_writes: [...minePaths.map(norm), ...contributed.map(norm), ...ALWAYS_ALLOWED],
    // A shared artifact is never forbidden, even though some phase declares it as
    // `produces`. `checkWrite` already lets it through; listing it under both keys
    // would hand the conductor a directive that contradicts itself, and a phase that
    // believes the glossary is off limits stops contributing terms to it.
    forbidden_writes: [
      ...ENGINE_OWNED,
      ...unique(others).filter((o) => !ALWAYS_ALLOWED.some((a) => under(o, a))),
    ],
  };
}

export interface WriteVerdict {
  allowed: boolean;
  reason: string;
  phase: string | null;
}

/**
 * Slice 9 intent isolation: a running phase may only write what it produces.
 * Paths that belong to no phase (docs/, engine/, README) stay writable — the
 * rule exists to stop Phase 3 from emitting Java, not to freeze the repo.
 *
 * A path is judged twice: as written, and as the file system will resolve it
 * (symlinks followed, the repo root's own symlinks included). Either reading being
 * refused refuses the write. The written form alone let a symlinked directory reach
 * `.arch/`; the resolved form alone would let Phase 3 write `services/` whenever
 * `services/` happens to be a symlink. On a case-insensitive file system both are
 * compared with case folded, so `.ARCH/acg-state.yaml` is the state file it opens.
 */
export function checkWrite(path: string, root = repoRoot()): WriteVerdict {
  const written = norm(relativize(path, root));
  // No engine state means no workflow has started: nothing to isolate.
  if (!existsSync(statePath(root))) {
    return { allowed: true, reason: "no engine state on disk", phase: null };
  }
  const state = loadState(root);
  const phase = state.cursor.phase;

  let resolved: string;
  let fold: boolean;
  try {
    const realRoot = realpathSync(resolve(root));
    fold = caseInsensitiveFs(realRoot);
    resolved = norm(repoRelative(realPathOf(resolve(root, path)), realRoot, fold));
  } catch (err) {
    // Fails closed. A path the guard cannot resolve is a path it cannot vouch for;
    // "does not exist yet" is already handled inside realPathOf and never lands here.
    return {
      allowed: false,
      reason:
        `${written} cannot be resolved (${errorCode(err)}), ` +
        "so the guard cannot tell what it would write",
      phase,
    };
  }
  const readings = [norm(repoRelative(resolve(root, path), resolve(root), fold))];
  if (resolved !== readings[0]) readings.push(resolved);

  let verdict: WriteVerdict | null = null;
  for (const [i, target] of readings.entries()) {
    const v = judge(target, written, phase, state.scope, root, fold);
    if (!v.allowed) {
      return i === 0 ? v : { ...v, reason: `${written} resolves to ${target}: ${v.reason}` };
    }
    verdict ??= v;
  }
  return verdict!;
}

/** One reading of a write target against the engine records and the running phase's intent. */
function judge(
  target: string,
  written: string,
  phase: string | null,
  scope: string | undefined,
  root: string,
  fold: boolean,
): WriteVerdict {
  for (const owned of ENGINE_OWNED) {
    if (pathUnder(target, owned, fold)) {
      return {
        allowed: false,
        reason: `${owned} is engine-owned — use acg.ts (report/gate/jump/redo), never a file write`,
        phase,
      };
    }
  }
  for (const ok of ALWAYS_ALLOWED) {
    if (pathUnder(target, ok, fold)) return { allowed: true, reason: "shared artifact", phase };
  }
  if (!phase) return { allowed: true, reason: "no active phase", phase };

  const intent = intentFor(phase, scope, root);
  if (intent.allowed_writes.some((a) => pathUnder(target, a, fold))) {
    return { allowed: true, reason: `within ${phase} produces`, phase };
  }
  const stolen = intent.forbidden_writes.find((f) => pathUnder(target, f, fold));
  if (stolen) {
    const owner = ownerOf(stolen, scope);
    return {
      allowed: false,
      reason: `${written} is produced by ${owner ?? "another phase"}, not by the active phase ${phase}`,
      phase,
    };
  }
  return { allowed: true, reason: "outside every phase's produces", phase };
}

function ownerOf(produced: string, scope?: string): string | null {
  for (const p of orderedPhases(scope)) {
    if (allPaths(p.produces).some((x) => norm(x) === produced)) return p.id;
  }
  return null;
}

/**
 * Whether a repo-relative target falls under an intent prefix.
 *
 * `foldCase` is for case-insensitive file systems, where `.ARCH/Audit/x.md` opens the
 * same file as `.arch/audit/x.md`. Exported so the comparison is tested on every
 * machine, not only on the ones whose file system folds case.
 */
export function pathUnder(target: string, prefix: string, foldCase = false): boolean {
  return foldCase ? under(target.toLowerCase(), prefix.toLowerCase()) : under(target, prefix);
}

function under(target: string, prefix: string): boolean {
  if (prefix.endsWith("/")) return target === prefix.slice(0, -1) || target.startsWith(prefix);
  if (prefix.endsWith("-")) return target.startsWith(prefix); // ".arch/assessment-" family
  return target === prefix || target.startsWith(`${prefix}/`);
}

function norm(p: string): string {
  return p.replace(/^\.\//, "");
}

/**
 * A write target as a repo-relative path, with `.` and `..` resolved.
 *
 * Relative paths are taken from the repo root; absolute ones (what Claude Code passes)
 * are made relative to it. A path that leaves the repo comes back absolute, so it
 * matches no phase's produces. Only stripping a leading `./` let
 * `engine/../.arch/acg-state.yaml` walk past every prefix check.
 */
export function relativize(path: string, root = repoRoot()): string {
  const base = resolve(root);
  return repoRelative(resolve(base, path), base, false);
}

/**
 * An absolute path relative to `base`, or itself when it lies outside `base`.
 * With `foldCase` the containment test ignores case, and so does the result.
 */
function repoRelative(abs: string, base: string, foldCase: boolean): string {
  const rel = foldCase ? relative(base.toLowerCase(), abs.toLowerCase()) : relative(base, abs);
  if (rel === "") return ".";
  if (isAbsolute(rel) || rel.split(sep)[0] === "..") return abs;
  return rel.split(sep).join("/");
}

/**
 * Most symlinks followed by hand along a dangling chain. As with Linux's MAXSYMLINKS (40),
 * the 40th link is still followed and needing a 41st is ELOOP.
 */
const MAX_LINK_HOPS = 40;

/**
 * Where a write to `abs` would land, symlinks followed.
 *
 * An existing target is `realpath`ed. A target that does not exist yet is the realpath of
 * its nearest existing ancestor with the rest appended — except that a dangling symlink on
 * the way is followed, not appended: writing through `docs/x.md -> ../.arch/audit/new.md`
 * creates the audit file. Any error other than "does not exist" is thrown.
 */
export function realPathOf(abs: string): string {
  let current = abs;
  const rest: string[] = [];
  let hops = 0;
  for (;;) {
    try {
      return join(realpathSync(current), ...rest);
    } catch (err) {
      if (errorCode(err) !== "ENOENT") throw err;
    }
    let link: string | null = null;
    try {
      if (lstatSync(current).isSymbolicLink()) link = readlinkSync(current);
    } catch (err) {
      if (errorCode(err) !== "ENOENT") throw err;
    }
    if (link !== null) {
      if (++hops > MAX_LINK_HOPS) {
        throw Object.assign(new Error(`too many links: ${abs}`), { code: "ELOOP" });
      }
      current = resolve(dirname(current), link);
      continue;
    }
    const parent = dirname(current);
    if (parent === current) return join(current, ...rest);
    rest.unshift(basename(current));
    current = parent;
  }
}

/**
 * Whether the file system holding `dir` ignores case.
 *
 * Probed, not assumed from the platform: macOS volumes can be case-sensitive, Linux can
 * mount case-insensitive ones, and Windows folds case per directory. The probe flips the
 * case of an existing name and asks whether that opens the same file.
 */
export function caseInsensitiveFs(dir: string): boolean {
  for (let probe = dir; ; probe = dirname(probe)) {
    const name = basename(probe);
    const flipped = flipCase(name);
    if (flipped !== name) {
      const real = statSync(probe);
      try {
        const other = statSync(join(dirname(probe), flipped));
        return other.ino === real.ino && other.dev === real.dev;
      } catch (err) {
        if (errorCode(err) === "ENOENT" || errorCode(err) === "ENOTDIR") return false;
        throw err;
      }
    }
    if (dirname(probe) === probe) return false; // no cased name anywhere up the path
  }
}

function flipCase(name: string): string {
  return [...name]
    .map((c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()))
    .join("");
}

function errorCode(err: unknown): string {
  return (err as NodeJS.ErrnoException | null)?.code ?? String(err);
}

function unique(xs: string[]): string[] {
  return [...new Set(xs)];
}
