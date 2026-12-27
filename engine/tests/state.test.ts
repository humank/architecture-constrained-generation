import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import {
  emptyState,
  loadState,
  refreshCursor,
  saveState,
  setScope,
  transition,
} from "../src/state.ts";
import { statePath } from "../src/paths.ts";
import { cleanup, scratchRoot } from "./helpers.ts";

const roots: string[] = [];
function root(): string {
  const r = scratchRoot();
  roots.push(r);
  return r;
}
afterEach(() => {
  while (roots.length) cleanup(roots.pop()!);
});

function complete(id = "00-requirements") {
  const s = emptyState();
  transition(s, id, "in_progress");
  transition(s, id, "awaiting_approval");
  transition(s, id, "completed");
  return s;
}

describe("six-state machine", () => {
  test("happy path pending → in_progress → awaiting → completed", () => {
    expect(complete().phases["00-requirements"].state).toBe("completed");
  });

  test("rejects illegal completed → in_progress", () => {
    const s = complete();
    expect(() => transition(s, "00-requirements", "in_progress")).toThrow(/Illegal transition/);
  });

  test("rejects illegal pending → completed", () => {
    const s = emptyState();
    expect(() => transition(s, "00-requirements", "completed")).toThrow(/Illegal transition/);
  });

  test("rejects illegal pending → awaiting_approval", () => {
    const s = emptyState();
    expect(() => transition(s, "00-requirements", "awaiting_approval")).toThrow(
      /Illegal transition/,
    );
  });

  test("redo is completed → pending, and clears the record", () => {
    const s = complete();
    s.phases["00-requirements"].blockers = [
      { sensor: "x", status: "fail", blocking: true, message: "m" },
    ];
    transition(s, "00-requirements", "pending");
    expect(s.phases["00-requirements"].state).toBe("pending");
    expect(s.phases["00-requirements"].completed_at).toBeNull();
    expect(s.phases["00-requirements"].blockers).toEqual([]);
  });

  test("rejection path awaiting → revising → awaiting", () => {
    const s = emptyState();
    transition(s, "00-requirements", "in_progress");
    transition(s, "00-requirements", "awaiting_approval");
    transition(s, "00-requirements", "revising");
    transition(s, "00-requirements", "awaiting_approval");
    expect(s.phases["00-requirements"].state).toBe("awaiting_approval");
  });

  test("an unknown phase cannot be transitioned", () => {
    expect(() => transition(emptyState(), "99-nope", "in_progress")).toThrow(/not in state/);
  });
});

describe("cursor", () => {
  test("cursor stops at the first phase that is neither completed nor skipped", () => {
    const s = emptyState();
    transition(s, "00-requirements", "skipped");
    transition(s, "01a-dst", "in_progress");
    refreshCursor(s);
    expect(s.cursor).toEqual({ phase: "01a-dst", state: "in_progress" });
  });

  test("cursor is done when every phase is completed or skipped", () => {
    const s = emptyState();
    for (const id of Object.keys(s.phases)) transition(s, id, "skipped");
    refreshCursor(s);
    expect(s.cursor).toEqual({ phase: null, state: "done" });
  });
});

describe("scope", () => {
  test("the patch scope carries only its own phases", () => {
    const s = emptyState("coffeeshop", "patch");
    expect(Object.keys(s.phases)).toEqual([
      "03-tactical",
      "04-specification",
      "08-implementation",
    ]);
  });

  test("switching scope keeps the state of shared phases", () => {
    const s = complete("03-tactical");
    const patched = setScope(s, "patch");
    expect(patched.scope).toBe("patch");
    expect(patched.phases["03-tactical"].state).toBe("completed");
    expect(patched.phases["00-requirements"]).toBeUndefined();
  });
});

describe("engine write guard", () => {
  /**
   * Every way engine code could start another process. A list, not one regex, so a
   * miss is easy to see and add to.
   */
  const SPAWNING: RegExp[] = [
    /\bchild_process\b/, // node:child_process, "child_process", require("child_process")
    /["'](?:node:)?cluster["']/, // cluster.fork()
    /["'](?:node:)?worker_threads["']/,
    /\bnew\s+Worker\s*\(/, // the Web Worker global
    /\bBun\s*\.\s*(?:spawn|spawnSync|\$)/, // Bun.spawn(), Bun.$`...`
    // import { spawn, $ } from "bun"   /   const { spawn } = require("bun")
    /\{[^}]*(?<![\w$])(?:spawn|spawnSync|\$)(?![\w$])[^}]*\}\s*(?:from\s*["']bun["']|=\s*(?:require\s*\(\s*["']bun["']\s*\)|Bun\b))/,
    // import * as bun from "bun" / import bun from "bun", then bun.spawn() or bun.$
    /\bimport\s+(?:\*\s+as\s+)?[\w$]+\s+from\s*["']bun["']/,
  ];

  /** Files under `dirs` (every file, whatever its extension) that match a SPAWNING form. */
  function spawningFiles(base: string, dirs: string[]): string[] {
    const offenders: string[] = [];
    for (const dir of dirs) {
      for (const ent of readdirSync(join(base, dir), { recursive: true, withFileTypes: true })) {
        if (!ent.isFile()) continue;
        const path = join(ent.parentPath, ent.name);
        const text = readFileSync(path, "utf8");
        if (SPAWNING.some((re) => re.test(text))) offenders.push(relative(base, path));
      }
    }
    return offenders.sort();
  }

  test("the engine spawns no subprocess, so nothing inherits the ACG_ENGINE marker", () => {
    // markEngineWrite() sets the marker process-wide, and a child process would inherit
    // it. That is safe only while the engine starts no children; one that does must
    // strip ACG_ENGINE from the child's environment, and then this list changes.
    // Every file is scanned, not only *.ts: a .js, .mjs or extensionless script under
    // src/ or hooks/ runs in the same process tree.
    expect(spawningFiles(join(import.meta.dir, ".."), ["src", "hooks"])).toEqual([]);
  });

  test("the no-subprocess scan catches every form it lists", () => {
    const forms: Record<string, string> = {
      "a.ts": `import { spawnSync } from "node:child_process";`,
      "b.ts": `import { spawn, $ } from "bun";`,
      "c.ts": `import { $ } from 'bun';\nawait $\`ls\`;`,
      "d.ts": `const { spawn } = require("bun");`,
      "e.ts": `const { spawnSync: run } = Bun;`,
      "f.ts": `import * as bun from "bun";\nbun.spawn(["ls"]);`,
      "g.ts": `import cluster from "node:cluster";\ncluster.fork();`,
      "h.ts": `import { Worker } from "worker_threads";`,
      "i.ts": `new Worker(new URL("./w.ts", import.meta.url));`,
      "j.ts": `Bun.spawn(["ls"]);`,
      "k.ts": `await Bun.$\`ls\`;`,
      "l.js": `const cp = require("child_process");`,
      "m.mjs": `import cluster from "cluster";`,
      "nested/n.cjs": `require("node:child_process").execSync("ls");`,
      "o": `#!/usr/bin/env bun\nimport { spawn } from "bun";`,
    };
    const base = mkdtempSync(join(tmpdir(), "acg-spawn-"));
    try {
      mkdirSync(join(base, "src/nested"), { recursive: true });
      for (const [rel, text] of Object.entries(forms)) writeFileSync(join(base, "src", rel), text);
      // Look-alikes that start no process and must not trip the scan.
      writeFileSync(join(base, "src/ok.ts"), [
        `import { file, write } from "bun";`,
        `import type { BunFile } from "bun";`,
        `const respawn = 1; const spawned = { spawnCount: 2 };`,
        `// the EKS cluster and its worker nodes`,
        `const clusterName = "coffeeshop"; const $price = 3;`,
      ].join("\n"));
      expect(spawningFiles(base, ["src"])).toEqual(
        Object.keys(forms).map((rel) => join("src", rel)).sort(),
      );
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("saveState refuses to write without the engine marker", () => {
    const r = root();
    const previous = process.env.ACG_ENGINE;
    delete process.env.ACG_ENGINE;
    try {
      expect(() => saveState(emptyState(), r)).toThrow(/owned by acg\.ts/);
      expect(existsSync(statePath(r))).toBe(false);
    } finally {
      process.env.ACG_ENGINE = previous;
    }
  });

  test("saveState writes and reloads with the marker set", () => {
    const r = root();
    saveState(complete(), r);
    expect(readFileSync(statePath(r), "utf8")).toContain("00-requirements");
    expect(loadState(r).phases["00-requirements"].state).toBe("completed");
  });
});
