import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, normalize } from "pathe";

import { afterAll, describe, expect, it } from "vitest";

import { changedSince, parseDiff } from "../src/diff.ts";
import type { LineRange } from "../src/generate.ts";
import { discoverTestFiles, findConfig, intersectChanges, parseMutateSpec, selectFiles } from "../src/select.ts";

const fixture = join(import.meta.dirname, "fixtures/basic");

describe("parseDiff", () => {
  it("reads changed line ranges from a zero-context diff", () => {
    const diff = [
      "diff --git a/src/a.ts b/src/a.ts",
      "index 1..2 100644",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -3 +3 @@ export const x = 1;",
      "-old",
      "+new",
      "@@ -10,0 +11,4 @@",
      "+added",
      "@@ -20,2 +24,0 @@",
      "-gone",
      "diff --git a/src/new.ts b/src/new.ts",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/src/new.ts",
      "@@ -0,0 +1,2 @@",
      "+a",
      "+b",
      "diff --git a/src/old.ts b/src/old.ts",
      "deleted file mode 100644",
      "--- a/src/old.ts",
      "+++ /dev/null",
      "@@ -1,2 +0,0 @@",
    ].join("\n");
    expect(Object.fromEntries(parseDiff(diff))).toEqual({
      "src/a.ts": [
        { start: 3, end: 3 },
        { start: 11, end: 14 },
        // A deletion marks the lines around it.
        { start: 24, end: 25 },
      ],
      "src/new.ts": [{ start: 1, end: 2 }],
    });
  });
});

describe("changedSince", () => {
  // The long path git reports: Windows runners have TEMP as a short 8.3 path (RUNNER~1).
  const repo = normalize(realpathSync.native(mkdtempSync(join(tmpdir(), "ox-mutator-git-"))));
  afterAll(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: repo });

  it("finds modified lines and untracked files", () => {
    git("init", "-q");
    writeFileSync(join(repo, "a.ts"), "one\ntwo\nthree\n");
    git("add", ".");
    git("commit", "-qm", "init");
    writeFileSync(join(repo, "a.ts"), "one\nTWO\nthree\nfour\n");
    writeFileSync(join(repo, "b.ts"), "new\n");
    for (const junk of [".stryker-tmp", "dist", "node_modules"]) {
      mkdirSync(join(repo, junk));
      writeFileSync(join(repo, junk, "c.ts"), "copy\n");
    }
    // A commit on another branch: --since that branch must not count its lines.
    git("checkout", "-qb", "upstream");
    writeFileSync(join(repo, "a.ts"), "ONE\ntwo\nthree\n");
    git("commit", "-qam", "upstream only");
    git("checkout", "-q", "-");
    writeFileSync(join(repo, "a.ts"), "one\nTWO\nthree\nfour\n");
    expect(Object.fromEntries(changedSince(repo, "upstream"))).toEqual({
      [join(repo, "a.ts")]: [{ start: 2, end: 2 }, { start: 4, end: 4 }],
      [join(repo, "b.ts")]: "all",
    });
    expect(Object.fromEntries(changedSince(repo, "HEAD"))).toEqual({
      [join(repo, "a.ts")]: [{ start: 2, end: 2 }, { start: 4, end: 4 }],
      [join(repo, "b.ts")]: "all",
    });
  });
});

describe("selection", () => {
  it("parses --mutate line ranges", () => {
    expect(parseMutateSpec("src/a.ts:10-20")).toEqual({ pattern: "src/a.ts", lines: { start: 10, end: 20 } });
    expect(parseMutateSpec("src/a.ts:7")).toEqual({ pattern: "src/a.ts", lines: { start: 7, end: 7 } });
    expect(parseMutateSpec("src/**/*.ts")).toEqual({ pattern: "src/**/*.ts", lines: undefined });
    expect(() => parseMutateSpec("a.ts:9-3")).toThrow(/ends before it starts/u);
  });

  it("expands globs to source files, never tests", async () => {
    const files = await selectFiles(fixture, ["src/*.ts"]);
    expect([...files.keys()].map((file) => file.slice(fixture.length + 1)).sort()).toEqual(["src/config.ts", "src/loop.ts", "src/math.ts", "src/messages.ts"]);
  });

  it("intersects selected lines with changed lines", () => {
    const selection = new Map<string, LineRange[] | "all">([["/r/a.ts", [{ start: 1, end: 10 }]], ["/r/b.ts", "all"]]);
    const changes = new Map<string, LineRange[] | "all">([
      ["/r/a.ts", [{ start: 8, end: 12 }]],
      ["/r/b.ts", [{ start: 3, end: 3 }]],
      ["/r/c.ts", "all"],
    ]);
    expect(Object.fromEntries(intersectChanges("/r", selection, changes))).toEqual({
      "/r/a.ts": [{ start: 8, end: 10 }],
      "/r/b.ts": [{ start: 3, end: 3 }],
    });
  });

  it("discovers co-located tests, else tests that import the file", async () => {
    expect(await discoverTestFiles(fixture, [join(fixture, "src/math.ts")])).toEqual([join(fixture, "src/math.test.ts")]);
    const root = join(import.meta.dirname, "..");
    expect(await discoverTestFiles(root, [join(root, "src/diff.ts")])).toEqual([join(root, "test/select.test.ts")]);
  });

  it("finds the nearest Vitest config", () => {
    expect(findConfig(join(fixture, "src"))).toBe(join(fixture, "vitest.config.ts"));
  });
});
