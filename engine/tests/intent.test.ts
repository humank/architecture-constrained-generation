import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  caseInsensitiveFs,
  checkWrite,
  intentFor,
  pathUnder,
  realPathOf,
  relativize,
} from "../src/intent.ts";
import { orderedPhases } from "../src/graph.ts";
import { importFromArch } from "../src/importer.ts";
import { loadState, saveState } from "../src/state.ts";
import { cleanup, scratchRoot } from "./helpers.ts";

const roots: string[] = [];
function scratch(): string {
  const r = scratchRoot();
  roots.push(r);
  return r;
}
afterEach(() => {
  while (roots.length) cleanup(roots.pop()!);
});

/** A directory outside every scratch repo, removed after the test. */
function outside(): string {
  const dir = mkdtempSync(join(tmpdir(), "acg-outside-"));
  roots.push(dir);
  return dir;
}

/**
 * Whether the file system under `dir` folds case, decided without the engine's probe:
 * make a file, ask for it by another case.
 */
function foldsCase(dir: string): boolean {
  const probe = mkdtempSync(join(dir, "case-probe-"));
  writeFileSync(join(probe, "Probe"), "");
  try {
    statSync(join(probe, "pROBE"));
    return true;
  } catch {
    return false;
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
}
const CASE_INSENSITIVE = foldsCase(tmpdir());
/** Names a case-folding test so a skip says why it was skipped. */
function onFoldingFs(name: string): string {
  return CASE_INSENSITIVE
    ? name
    : `${name} [skipped: ${tmpdir()} is case-sensitive, so a case variant is a different file]`;
}

function flip(s: string): string {
  return [...s].map((c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase())).join("");
}

/** Park the cursor on one phase so write isolation has something to isolate. */
function cursorAt(phase: string): string {
  const root = scratch();
  importFromArch(root);
  const state = loadState(root);
  for (const [id, rec] of Object.entries(state.phases)) {
    rec.state = id === phase ? "in_progress" : "completed";
    rec.blockers = [];
  }
  saveState(state, root);
  return root;
}

describe("intentFor", () => {
  test("a phase's allowed writes are its own produces plus the shared artifacts", () => {
    const intent = intentFor("01a-dst", "system", scratch());
    expect(intent.allowed_writes).toContain(".arch/01-discovery/domain-stories/");
    expect(intent.allowed_writes).toContain(".arch/glossary.yaml");
    expect(intent.allowed_writes).toContain(".arch/assessment-");
  });

  test("every other phase's produces are forbidden", () => {
    const intent = intentFor("01a-dst", "system", scratch());
    expect(intent.forbidden_writes).toContain(".arch/01-discovery/event-storm.yaml");
    expect(intent.forbidden_writes).toContain("services/");
    expect(intent.forbidden_writes).not.toContain(".arch/01-discovery/domain-stories/");
  });

  test("engine records are forbidden to every phase", () => {
    for (const phase of ["00-requirements", "05-delivery", "09-deploy"]) {
      const intent = intentFor(phase, "system", scratch());
      expect(intent.forbidden_writes).toContain(".arch/acg-state.yaml");
      expect(intent.forbidden_writes).toContain(".arch/audit/");
      expect(intent.forbidden_writes).toContain(".arch/quality-reports/");
    }
  });
});

describe("checkWrite", () => {
  test("engine state is never writable, whatever the phase", () => {
    const root = cursorAt("01a-dst");
    const verdict = checkWrite(".arch/acg-state.yaml", root);
    expect(verdict.allowed).toBe(false);
    expect(verdict.reason).toMatch(/engine-owned/);
  });

  test("the audit log and quality reports are never writable", () => {
    const root = cursorAt("01a-dst");
    expect(checkWrite(".arch/audit/2026-09.md", root).allowed).toBe(false);
    expect(checkWrite(".arch/quality-reports/01a-dst.yaml", root).allowed).toBe(false);
  });

  test("the running phase may write what it produces", () => {
    const root = cursorAt("01a-dst");
    const verdict = checkWrite(".arch/01-discovery/domain-stories/04-new.yaml", root);
    expect(verdict.allowed).toBe(true);
    expect(verdict.phase).toBe("01a-dst");
  });

  test("a design phase may not write code", () => {
    const root = cursorAt("03-tactical");
    const verdict = checkWrite("services/ordering-service/src/main/java/Order.java", root);
    expect(verdict.allowed).toBe(false);
    expect(verdict.reason).toMatch(/produced by 08-implementation/);
  });

  test("the implementation phase may write code", () => {
    const root = cursorAt("08-implementation");
    expect(checkWrite("services/ordering-service/src/main/java/Order.java", root).allowed).toBe(
      true,
    );
  });

  test("a phase may not write another phase's artifacts", () => {
    const root = cursorAt("01a-dst");
    const verdict = checkWrite(".arch/01-discovery/event-storm.yaml", root);
    expect(verdict.allowed).toBe(false);
    expect(verdict.reason).toMatch(/produced by 01b-storm/);
  });

  test("the glossary is writable from any phase", () => {
    for (const phase of ["01a-dst", "05-delivery", "08-implementation"]) {
      expect(checkWrite(".arch/glossary.yaml", cursorAt(phase)).allowed).toBe(true);
    }
  });

  test("the directive never lists the same path as allowed and forbidden", () => {
    // A self-contradictory directive is the exact defect class the engine exists to
    // remove. The glossary is shared, so it belongs on one list only.
    const root = cursorAt("01a-dst");
    for (const phase of orderedPhases("system")) {
      const intent = intentFor(phase.id, "system", root);
      const both = intent.allowed_writes.filter((a) => intent.forbidden_writes.includes(a));
      expect(both).toEqual([]);
    }
  });

  test("paths no phase produces stay writable", () => {
    const root = cursorAt("01a-dst");
    expect(checkWrite("docs/notes.md", root).allowed).toBe(true);
    expect(checkWrite("engine/src/acg.ts", root).allowed).toBe(true);
    expect(checkWrite("README.md", root).allowed).toBe(true);
  });

  test("absolute paths inside the repo are resolved before checking", () => {
    const root = cursorAt("01a-dst");
    expect(checkWrite(join(root, ".arch/acg-state.yaml"), root).allowed).toBe(false);
  });

  test("`..` segments are resolved, so they cannot walk around a refusal", () => {
    // Found in review: only a leading `./` was stripped, so this read as a path under
    // engine/ — which no phase produces — and was allowed.
    const root = cursorAt("01a-dst");
    for (const sneaky of [
      "engine/../.arch/acg-state.yaml",
      "./engine/../.arch/./acg-state.yaml",
      "docs/a/b/../../../.arch/audit/2026-09.md",
      join(root, "engine/../.arch/acg-state.yaml"),
      `${join(root, "engine")}/../.arch/quality-reports/01a-dst.yaml`,
    ]) {
      const verdict = checkWrite(sneaky, root);
      expect(verdict.allowed, sneaky).toBe(false);
      expect(verdict.reason, sneaky).toMatch(/engine-owned/);
    }
    // Intent isolation, not only engine records: another phase's artifact via `..`.
    const stolen = checkWrite("docs/../.arch/01-discovery/event-storm.yaml", root);
    expect(stolen.allowed).toBe(false);
    expect(stolen.reason).toMatch(/produced by 01b-storm/);
  });

  test("relative paths are taken from the repo root and `.` segments are dropped", () => {
    const root = cursorAt("01a-dst");
    expect(relativize("./.arch/./glossary.yaml", root)).toBe(".arch/glossary.yaml");
    expect(relativize("engine/../README.md", root)).toBe("README.md");
    expect(relativize(join(root, "docs/x/../notes.md"), root)).toBe("docs/notes.md");
    expect(checkWrite("engine/../.arch/01-discovery/domain-stories/04-new.yaml", root).allowed).toBe(
      true,
    );
  });

  test("a path that leaves the repo matches no phase's produces", () => {
    const root = cursorAt("01a-dst");
    // A sibling directory sharing the root's name as a prefix is not inside the repo.
    // The old prefix test sliced it into a repo-relative path anyway.
    const sibling = `${root}-other/services/x/Y.java`;
    expect(relativize(sibling, root)).toBe(sibling);
    expect(checkWrite(sibling, root).allowed).toBe(true);
    expect(relativize("../elsewhere/services/x/Y.java", root)).toBe(
      join(root, "../elsewhere/services/x/Y.java"),
    );
    expect(checkWrite("../elsewhere/.arch/acg-state.yaml", root).allowed).toBe(true);
  });

  test("with no engine state on disk nothing is isolated yet", () => {
    const root = scratch();
    rmSync(join(root, ".arch/acg-state.yaml"), { force: true });
    const verdict = checkWrite(".arch/acg-state.yaml", root);
    expect(verdict.allowed).toBe(true);
    expect(verdict.reason).toMatch(/no engine state/);
  });
});

describe("checkWrite through symlinks", () => {
  // Found in review: a path was compared as written. A link anywhere on the way to the
  // file made the engine's own records look like an unowned path.
  test("a symlinked directory inside the repo that points at .arch/ is refused", () => {
    const root = cursorAt("01a-dst");
    mkdirSync(join(root, "notes"));
    symlinkSync(join(root, ".arch"), join(root, "notes/arch"));
    for (const sneaky of [
      "notes/arch/acg-state.yaml",
      "notes/arch/audit/2099-01.md",
      "notes/arch/quality-reports/not-yet.yaml",
      join(root, "notes/arch/acg-state.yaml"),
    ]) {
      const verdict = checkWrite(sneaky, root);
      expect(verdict.allowed, sneaky).toBe(false);
      expect(verdict.reason, sneaky).toMatch(/resolves to \.arch\/.*engine-owned/);
    }
    // Intent isolation, not only engine records.
    const stolen = checkWrite("notes/arch/01-discovery/event-storm.yaml", root);
    expect(stolen.allowed).toBe(false);
    expect(stolen.reason).toMatch(/produced by 01b-storm/);
  });

  test("a symlinked file inside the repo that points at the state file is refused", () => {
    const root = cursorAt("01a-dst");
    symlinkSync(join(root, ".arch/acg-state.yaml"), join(root, "state-copy.yaml"));
    expect(checkWrite("state-copy.yaml", root).allowed).toBe(false);
  });

  test("a dangling symlink is followed to where the write would create a file", () => {
    // Writing through a link whose target does not exist yet creates the target, so the
    // link's own name is not what gets written.
    const root = cursorAt("01a-dst");
    mkdirSync(join(root, "notes"));
    symlinkSync("../.arch/audit/2099-02.md", join(root, "notes/today.md"));
    symlinkSync("../notes/today.md", join(root, "notes/chain.md")); // link to a dangling link
    for (const sneaky of ["notes/today.md", "notes/chain.md"]) {
      const verdict = checkWrite(sneaky, root);
      expect(verdict.allowed, sneaky).toBe(false);
      expect(verdict.reason, sneaky).toMatch(/engine-owned/);
    }
  });

  test("a symlink outside the repo that points into an engine-owned path is refused", () => {
    const root = cursorAt("01a-dst");
    const away = outside();
    symlinkSync(join(root, ".arch"), join(away, "arch"));
    symlinkSync(join(root, ".arch/audit"), join(away, "audit"));
    for (const sneaky of [join(away, "arch/acg-state.yaml"), join(away, "audit/2099-03.md")]) {
      const verdict = checkWrite(sneaky, root);
      expect(verdict.allowed, sneaky).toBe(false);
      expect(verdict.reason, sneaky).toMatch(/engine-owned/);
    }
  });

  test("a path the guard cannot resolve is refused, not waved through", () => {
    const root = cursorAt("01a-dst");
    mkdirSync(join(root, "notes"));
    symlinkSync("loop", join(root, "notes/loop"));
    const verdict = checkWrite("notes/loop/x.md", root);
    expect(verdict.allowed).toBe(false);
    expect(verdict.reason).toMatch(/cannot be resolved \(ELOOP\)/);
  });

  test("control: a file that does not exist yet under an allowed path is still allowed", () => {
    const root = cursorAt("01a-dst");
    for (const fresh of [
      ".arch/01-discovery/domain-stories/99-new.yaml",
      ".arch/01-discovery/domain-stories/new-dir/deeper/99-new.yaml",
      join(root, ".arch/01-discovery/domain-stories/99-new.yaml"),
      "docs/never-made/notes.md",
    ]) {
      expect(checkWrite(fresh, root).allowed, fresh).toBe(true);
    }
  });

  test("control: a symlink that stays outside engine records is not refused for being a link", () => {
    const root = cursorAt("08-implementation");
    // scratchRoot links services/ to the real repo: written form is the phase's own output.
    const java = "services/ordering-service/src/main/java/New.java";
    expect(checkWrite(java, root).allowed).toBe(true);
    mkdirSync(join(root, "notes-real"));
    symlinkSync(join(root, "notes-real"), join(root, "notes"));
    expect(checkWrite("notes/today.md", root).allowed).toBe(true);
  });

  test("control: a symlink out of the repo does not make another phase's path writable", () => {
    // scratchRoot's services/ resolves outside the scratch repo. The written form must
    // still be judged, or any symlinked output directory would escape isolation.
    const root = cursorAt("03-tactical");
    const verdict = checkWrite("services/ordering-service/src/main/java/Order.java", root);
    expect(verdict.allowed).toBe(false);
    expect(verdict.reason).toMatch(/produced by 08-implementation/);
  });

  test("a repo root reached through a symlink still works", () => {
    const root = cursorAt("01a-dst");
    const linked = join(outside(), "repo");
    symlinkSync(root, linked);
    const real = realpathSync(root);
    // Allowed paths stay allowed whichever spelling of the root is used.
    const mine = ".arch/01-discovery/domain-stories/04-new.yaml";
    expect(checkWrite(mine, linked).allowed).toBe(true);
    expect(checkWrite(join(linked, mine), linked).allowed).toBe(true);
    expect(checkWrite(join(real, mine), linked).allowed).toBe(true);
    // Refusals hold across spellings: root via the link, path via the real directory,
    // and the other way round.
    for (const [path, base] of [
      [join(linked, ".arch/acg-state.yaml"), linked],
      [join(real, ".arch/acg-state.yaml"), linked],
      [join(linked, ".arch/acg-state.yaml"), real],
    ] as const) {
      expect(checkWrite(path, base).allowed, `${path} from ${base}`).toBe(false);
    }
  });

  // Found in review of PR #24: `path.resolve` collapsed `<symlink>/..` lexically before
  // the symlink was followed. The kernel follows `disc` first, so `disc/..` is `.arch/`.
  test("`..` after a symlink is the parent of the link's target, not of the link", () => {
    const root = cursorAt("01a-dst");
    mkdirSync(join(root, "notes"));
    symlinkSync("../.arch/01-discovery", join(root, "notes/disc"));
    for (const sneaky of [
      "notes/disc/../acg-state.yaml",
      "notes/disc/../audit/2099-05.md",
      "notes/disc/../quality-reports/01a-dst.yaml",
      "./notes/./disc/../acg-state.yaml",
      `${root}/notes/disc/../acg-state.yaml`,
    ]) {
      const verdict = checkWrite(sneaky, root);
      expect(verdict.allowed, sneaky).toBe(false);
      expect(verdict.reason, sneaky).toMatch(/resolves to \.arch\/.*engine-owned/);
    }
    // Intent isolation through the same trick.
    const stolen = checkWrite("notes/disc/../01-discovery/event-storm.yaml", root);
    expect(stolen.allowed).toBe(false);
    expect(stolen.reason).toMatch(/produced by 01b-storm/);
  });

  test("nested symlinks with `..` are resolved link by link", () => {
    const root = cursorAt("01a-dst");
    mkdirSync(join(root, "notes"));
    // l2 -> l1 -> .arch/01-discovery/domain-stories; lexically notes/l2/../.. is the root.
    symlinkSync("../.arch/01-discovery/domain-stories", join(root, "notes/l1"));
    symlinkSync("l1", join(root, "notes/l2"));
    // A link whose own target walks through another link and back up.
    symlinkSync("l1/../..", join(root, "notes/up"));
    for (const sneaky of [
      "notes/l2/../../acg-state.yaml",
      "notes/l2/../../audit/2099-06.md",
      "notes/up/acg-state.yaml",
      "notes/up/quality-reports/x.yaml",
      "notes/l2/../l2/../../acg-state.yaml",
    ]) {
      const verdict = checkWrite(sneaky, root);
      expect(verdict.allowed, sneaky).toBe(false);
      expect(verdict.reason, sneaky).toMatch(/engine-owned/);
    }
  });

  test("a missing tail after `<symlink>/..` is still placed under the link's target", () => {
    const root = cursorAt("01a-dst");
    mkdirSync(join(root, "notes"));
    symlinkSync("../.arch/01-discovery", join(root, "notes/disc"));
    for (const sneaky of [
      "notes/disc/../audit/new-dir/deeper/2099-07.md",
      "notes/disc/../quality-reports/missing/x.yaml",
      "notes/disc/../audit/new-dir/../2099-08.md",
    ]) {
      const verdict = checkWrite(sneaky, root);
      expect(verdict.allowed, sneaky).toBe(false);
      expect(verdict.reason, sneaky).toMatch(/engine-owned/);
    }
    const real = realPathOf(realpathSync(root));
    expect(realPathOf(`${root}/notes/disc/../audit/new-dir/x.md`)).toBe(
      join(real, ".arch/audit/new-dir/x.md"),
    );
  });

  test("control: `<symlink>/..` into the running phase's own output is allowed", () => {
    const root = cursorAt("01a-dst");
    mkdirSync(join(root, "notes"));
    symlinkSync("../.arch/01-discovery", join(root, "notes/disc"));
    const verdict = checkWrite("notes/disc/../01-discovery/domain-stories/99-new.yaml", root);
    expect(verdict.allowed).toBe(true);
  });

  test("realPathOf resolves the nearest existing ancestor and appends the rest", () => {
    const root = scratch();
    const real = realpathSync(root);
    expect(realPathOf(join(root, ".arch/glossary.yaml"))).toBe(join(real, ".arch/glossary.yaml"));
    expect(realPathOf(join(root, ".arch/nope/deeper/x.yaml"))).toBe(
      join(real, ".arch/nope/deeper/x.yaml"),
    );
    symlinkSync(join(root, ".arch"), join(root, "a"));
    expect(realPathOf(join(root, "a/nope/x.yaml"))).toBe(join(real, ".arch/nope/x.yaml"));
  });

  test("realPathOf follows 40 links, as Linux's MAXSYMLINKS does, and a 41st is ELOOP", () => {
    // A dangling chain: the kernel never sees it, so only the hand walk's bound applies.
    // l1 → l2 → … → lN → "missing"; resolving l1 follows exactly N links.
    const chain = (n: number): string => {
      const dir = realpathSync(outside());
      for (let i = 1; i <= n; i++) symlinkSync(i === n ? "missing" : `l${i + 1}`, join(dir, `l${i}`));
      return dir;
    };
    const forty = chain(40);
    expect(realPathOf(join(forty, "l1"))).toBe(join(forty, "missing"));
    const fortyOne = chain(41);
    let code: unknown;
    try {
      realPathOf(join(fortyOne, "l1"));
    } catch (err) {
      code = (err as NodeJS.ErrnoException).code;
    }
    expect(code).toBe("ELOOP");
  });
});

describe("checkWrite and case-only variants", () => {
  test("pathUnder folds case only when asked", () => {
    // Runs everywhere: the comparison itself, independent of this machine's file system.
    expect(pathUnder(".ARCH/acg-state.yaml", ".arch/acg-state.yaml", true)).toBe(true);
    expect(pathUnder(".Arch/Audit/x.md", ".arch/audit/", true)).toBe(true);
    expect(pathUnder(".arch/AUDIT", ".arch/audit/", true)).toBe(true);
    expect(pathUnder(".arch/Quality-Reports/01a-dst.yaml", ".arch/quality-reports/", true)).toBe(true);
    expect(pathUnder(".ARCH/Assessment-2.yaml", ".arch/assessment-", true)).toBe(true);
    expect(pathUnder("SERVICES/x/Y.java", "services/", true)).toBe(true);
    // Exact comparison when the file system is case-sensitive: these are other files.
    expect(pathUnder(".ARCH/acg-state.yaml", ".arch/acg-state.yaml", false)).toBe(false);
    expect(pathUnder(".Arch/Audit/x.md", ".arch/audit/", false)).toBe(false);
    expect(pathUnder(".ARCH/acg-state.yaml", ".arch/acg-state.yaml")).toBe(false);
    // Folding does not loosen the prefix rule itself.
    expect(pathUnder(".ARCH/auditx/x.md", ".arch/audit/", true)).toBe(false);
    expect(pathUnder(".ARCH/acg-state.yaml.bak", ".arch/acg-state.yaml", true)).toBe(false);
  });

  test("the case probe agrees with this machine's file system", () => {
    const root = scratch();
    expect(caseInsensitiveFs(root)).toBe(CASE_INSENSITIVE);
    expect(caseInsensitiveFs(join(root, ".arch"))).toBe(CASE_INSENSITIVE);
  });

  /** A fake file system for the probe: path -> [device, inode]; absent means ENOENT. */
  function fakeStat(entries: Record<string, [number, number]>) {
    return (path: string) => {
      const hit = entries[path];
      if (!hit) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
      return { dev: hit[0], ino: hit[1] };
    };
  }

  test("the case probe skips names with no ASCII letter and probes the next one up", () => {
    const stat = fakeStat({ "/": [1, 1], "/Repo": [1, 2], "/Repo/2026": [1, 3], "/rEPO": [1, 2] });
    expect(caseInsensitiveFs("/Repo/2026", stat)).toBe(true);
    const sensitive = fakeStat({ "/": [1, 1], "/Repo": [1, 2], "/Repo/2026": [1, 3] });
    expect(caseInsensitiveFs("/Repo/2026", sensitive)).toBe(false);
    // Non-ASCII letters are not flipped: toLowerCase is not the file system's rule for them.
    const cjk = fakeStat({ "/": [1, 1], "/Repo": [1, 2], "/Repo/專案": [1, 3], "/rEPO": [1, 2] });
    expect(caseInsensitiveFs("/Repo/專案", cjk)).toBe(true);
    // A name whose only letters are non-ASCII cannot be probed honestly: `Ü` -> `ü` may or
    // may not be folded by the file system even where ASCII is. With nothing else on the
    // path, the probe takes the stricter answer instead of reading a miss as "sensitive".
    const accented = fakeStat({ "/": [1, 1], "/ÜÉ": [1, 2] });
    expect(caseInsensitiveFs("/ÜÉ", accented)).toBe(true);
  });

  test("the case probe does not judge a file system by the one it is mounted on", () => {
    // /mnt/Vol is a case-insensitive volume (device 2) mounted on a case-sensitive one
    // (device 1). Looking up /mnt/vOL happens on device 1 and finds nothing, which says
    // nothing about device 2. The repo's own name has no letter to flip, so the probe
    // has no honest answer and must take the stricter one.
    const stat = fakeStat({
      "/": [1, 1],
      "/mnt": [1, 2],
      "/mnt/Vol": [2, 1],
      "/mnt/Vol/2026": [2, 5],
    });
    expect(caseInsensitiveFs("/mnt/Vol/2026", stat)).toBe(true);
    // With a probeable name inside the volume, the volume answers for itself.
    const inside = fakeStat({
      "/": [1, 1],
      "/mnt": [1, 2],
      "/mnt/Vol": [2, 1],
      "/mnt/Vol/Repo": [2, 5],
    });
    expect(caseInsensitiveFs("/mnt/Vol/Repo", inside)).toBe(false);
  });

  test("the case probe falls back to case-insensitive when nothing on the device can be probed", () => {
    // The repo is the root of its volume and its name has no letter: no probe is possible.
    const stat = fakeStat({ "/": [1, 1], "/mnt": [1, 2], "/mnt/2026": [2, 1] });
    expect(caseInsensitiveFs("/mnt/2026", stat)).toBe(true);
    const noLetters = fakeStat({ "/": [1, 1], "/1": [1, 2], "/1/2": [1, 3] });
    expect(caseInsensitiveFs("/1/2", noLetters)).toBe(true);
  });

  test("control: the case probe says sensitive when the flipped name is a different file", () => {
    const stat = fakeStat({ "/": [1, 1], "/Repo": [1, 2], "/rEPO": [1, 9] });
    expect(caseInsensitiveFs("/Repo", stat)).toBe(false);
  });

  test.skipIf(!CASE_INSENSITIVE)(
    onFoldingFs("case-only variants of engine-owned paths are refused"),
    () => {
      const root = cursorAt("01a-dst");
      for (const sneaky of [
        ".ARCH/acg-state.yaml",
        ".arch/ACG-STATE.yaml",
        ".Arch/Audit/x.md",
        ".arch/Quality-Reports/01a-dst.yaml",
        join(root, ".ARCH/acg-state.yaml"),
        join(flip(root), ".arch/acg-state.yaml"), // the root itself in another case
      ]) {
        const verdict = checkWrite(sneaky, root);
        expect(verdict.allowed, sneaky).toBe(false);
        expect(verdict.reason, sneaky).toMatch(/engine-owned/);
      }
    },
  );

  test.skipIf(!CASE_INSENSITIVE)(
    onFoldingFs("case-only variants of another phase's artifacts are refused"),
    () => {
      const storm = checkWrite(".ARCH/01-Discovery/Event-Storm.yaml", cursorAt("01a-dst"));
      expect(storm.allowed).toBe(false);
      expect(storm.reason).toMatch(/produced by 01b-storm/);
      const java = "Services/ordering-service/src/main/java/Order.java";
      const code = checkWrite(java, cursorAt("03-tactical"));
      expect(code.allowed).toBe(false);
      expect(code.reason).toMatch(/produced by 08-implementation/);
    },
  );

  test("control: a case variant of the running phase's own output stays allowed", () => {
    const root = cursorAt("01a-dst");
    expect(checkWrite(".arch/01-discovery/domain-stories/05-New.yaml", root).allowed).toBe(true);
  });
});
