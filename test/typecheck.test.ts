import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, normalize } from "pathe";

import { beforeEach, describe, expect, it, vi } from "vitest";

import { generateMutants, type Mutant } from "../src/generate.ts";
import { startTypecheck, typecheckSurvivors } from "../src/typecheck.ts";

const typed = join(import.meta.dirname, "fixtures/typed");

const mutantsOf = (files: ReadonlyArray<string>): Mutant[] =>
  files.reduce<Mutant[]>((all, file) => {
    const path = join(typed, file);
    return [...all, ...generateMutants(path, readFileSync(path, "utf8"), { firstId: all.length + 1 })];
  }, []);

const verdicts = async (mutants: ReadonlyArray<Mutant>) => {
  const result = await typecheckSurvivors(mutants, { cwd: typed, concurrency: 2, log: () => undefined });
  const named = Object.fromEntries(
    mutants.map((mutant) => [`${mutant.file.split("/").pop()}: ${mutant.original} -> ${mutant.replacement}`, result.errors.get(mutant.id)?.replace(/^.*?(TS\d+).*$/u, "$1") ?? "compiles"]),
  );
  return { result, named };
};

describe("typecheckSurvivors", () => {
  it("judges survivors whose exports keep their types in one run", async () => {
    const mutants = mutantsOf(["src/mode.ts"]);
    const { result, named } = await verdicts(mutants);
    expect(result.runs).toBe(1);
    expect(result.checked).toBe(mutants.length);
    expect(result.errors.size).toBe(4);
    expect(named['mode.ts: "slow" -> ""']).toBe("TS2322");
    expect(named["mode.ts: asked > limit -> true"]).toBe("compiles");
  });

  it("gives survivors whose exported types change a run of their own, to catch errors in importers", async () => {
    const { result, named } = await verdicts(mutantsOf(["src/levels.ts"]));
    expect(named).toEqual({
      'levels.ts: ["low", "high"] -> []': "TS2322",
      'levels.ts: "low" -> ""': "compiles",
      'levels.ts: "high" -> ""': "TS2322",
    });
    // The batch, then each of the three; the errors are in the importer.
    expect(result.runs).toBe(4);
    expect([...result.errors.values()].every((error) => error.includes("src/top.ts"))).toBe(true);
  });

  it("matches one survivor at a time, whatever the batch can't vouch for", async () => {
    const mutants = mutantsOf(["src/mode.ts", "src/levels.ts", "src/counter.ts"]);
    const batched = await verdicts(mutants);
    const alone = await Promise.all(mutants.map(async (mutant) => (await verdicts([mutant])).named));
    expect(batched.named).toEqual(Object.assign({}, ...alone));
    expect(batched.named["counter.ts: this.count + 1 -> this.count - 1"]).toBe("compiles");
  });

  it("still checks the types of a batch when some of its mutants don't parse", async () => {
    const mutants = mutantsOf(["src/steps.ts", "src/more-steps.ts", "src/mode.ts"]);
    const { result, named } = await verdicts(mutants);
    expect(named["steps.ts: !(yield* ready()) -> yield* ready()"]).toBe("TS1109");
    expect(named["more-steps.ts: !(yield* ready()) -> yield* ready()"]).toBe("TS1109");
    // In a file with a mutant that doesn't parse, and in one without.
    expect(named['steps.ts: "slow" -> ""']).toBe("TS2322");
    expect(named['mode.ts: "slow" -> ""']).toBe("TS2322");
    expect(named["mode.ts: asked > limit -> true"]).toBe("compiles");
    // The syntax errors all come at once: a run for them, and one for the types.
    expect(result.runs).toBe(2);
    const alone = await Promise.all(mutants.map(async (mutant) => (await verdicts([mutant])).named));
    expect(named).toEqual(Object.assign({}, ...alone));
  });

  it("doesn't blame the project's own type errors on a survivor when another doesn't parse", async () => {
    // The long path git reports: Windows runners have TEMP as a short 8.3 path (RUNNER~1).
    const repository = normalize(realpathSync.native(mkdtempSync(join(tmpdir(), "oxm-baseline-"))));
    try {
      cpSync(typed, repository, { recursive: true });
      writeFileSync(join(repository, "src/broken.ts"), 'export const broken: number = "one";\n');
      execFileSync("git", ["init", "-q"], { cwd: repository });
      const steps = join(repository, "src/steps.ts");
      const script = join(repository, "src/script.ts");
      writeFileSync(script, "const next = (count: number): number => count + 1;\n");
      const unparsed = generateMutants(steps, readFileSync(steps, "utf8"), { firstId: 1 }).filter((mutant) => mutant.replacement === "yield* ready()");
      // A script, not a module, can't be cloned: a run of its own judges it against the baseline.
      const minus = generateMutants(script, readFileSync(script, "utf8"), { firstId: 100 }).filter((mutant) => mutant.replacement === "count - 1");
      expect([unparsed.length, minus.length]).toEqual([1, 1]);
      const tsc = join(import.meta.dirname, "../node_modules/typescript/bin/tsc");
      const result = await typecheckSurvivors([...unparsed, ...minus], { cwd: repository, command: `node "${tsc}"`, concurrency: 1, log: () => undefined });
      expect([...result.errors.keys()]).toEqual(unparsed.map((mutant) => mutant.id));
    } finally {
      rmSync(repository, { recursive: true, force: true });
    }
  });
});

describe("startTypecheck", () => {
  it("checks every candidate at once, then judges only the survivors", async () => {
    const mutants = mutantsOf(["src/mode.ts", "src/levels.ts"]);
    const named = (text: string) => mutants.find((mutant) => `${mutant.file.split("/").pop()}: ${mutant.original} -> ${mutant.replacement}` === text);
    const slow = named('mode.ts: "slow" -> ""');
    const fast = named('mode.ts: "fast" -> ""');
    const low = named('levels.ts: "low" -> ""');
    const high = named('levels.ts: "high" -> ""');
    const typecheck = startTypecheck(mutants, { cwd: typed, concurrency: 2, log: () => undefined });
    // `fast` and `high` don't compile either, but their tests killed them.
    const result = await typecheck.judge([slow, low].filter((mutant) => mutant !== undefined));
    expect([...result.errors.keys()]).toEqual([slow?.id]);
    expect(result.checked).toBe(2);
    // The batch, then `low` alone: its exports change. Never `high` nor any other killed one.
    expect(result.runs).toBe(2);
    expect(fast).toBeDefined();
    expect(high).toBeDefined();
  });

  it("stops a batch still running to make room for the tests, then runs it on the survivors", async () => {
    const mutants = mutantsOf(["src/mode.ts", "src/levels.ts"]);
    const slow = mutants.filter((mutant) => mutant.original === '"slow"' || mutant.original === '"low"');
    vi.stubEnv("OXM_DEBUG", "1");
    const logs: string[] = [];
    const typecheck = startTypecheck(mutants, { cwd: typed, command: `node ${join(typed, "slow-tsc.mjs")}`, concurrency: 2, log: (line) => logs.push(line) });
    typecheck.makeRoom();
    const result = await typecheck.judge(slow);
    vi.unstubAllEnvs();
    expect(logs.filter((line) => line.includes("in one run"))).toEqual([
      `debug: type checking ${mutants.length} mutants in one run, beside the tests`,
      "debug: type checking 2 mutants in one run",
      "debug: 1 survivors judged in one run, 1 need their own",
    ]);
    expect([...result.errors.keys()]).toEqual(slow.filter((mutant) => mutant.original === '"slow"').map((mutant) => mutant.id));
    // The stopped batch doesn't count: a batch of the two, then `low` alone.
    expect(result.runs).toBe(2);
  });

  it("keeps a batch done before the tests needed the room", async () => {
    const mutants = mutantsOf(["src/mode.ts"]);
    const typecheck = startTypecheck(mutants, { cwd: typed, concurrency: 2, log: () => undefined });
    // Judging an empty set would dispose it; a long enough wait lets the batch end instead.
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    typecheck.makeRoom();
    const result = await typecheck.judge(mutants);
    expect(result.runs).toBe(1);
    expect(result.errors.size).toBe(4);
  });

  describe("cleans up", () => {
    let temporary = "";
    const leftovers = () => readdirSync(temporary);
    const base = tmpdir();
    beforeEach(() => {
      // Its own temporary folder, to see what's left in it.
      temporary = mkdtempSync(join(base, "oxm-cleanup-"));
      // os.tmpdir() reads TMPDIR on POSIX, TEMP and TMP on Windows.
      for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, temporary);
      return () => {
        vi.unstubAllEnvs();
        rmSync(temporary, { recursive: true, force: true });
      };
    });

    it("when disposed mid-run", async () => {
      const listeners = process.listenerCount("exit");
      const typecheck = startTypecheck(mutantsOf(["src/mode.ts"]), { cwd: typed, concurrency: 2, log: () => undefined });
      expect(leftovers()).toHaveLength(1);
      expect(process.listenerCount("exit")).toBe(listeners + 1);
      await typecheck.dispose();
      expect(leftovers()).toEqual([]);
      expect(process.listenerCount("exit")).toBe(listeners);
    });

    it("stopping every process the checker started", async () => {
      const typecheck = startTypecheck(mutantsOf(["src/mode.ts"]), { cwd: typed, command: `node ${join(typed, "forking-tsc.mjs")}`, concurrency: 2, log: () => undefined });
      const [mirror] = leftovers();
      await vi.waitFor(() => expect(existsSync(join(temporary, mirror ?? "", "test/fixtures/typed/started"))).toBe(true), { timeout: 10_000 });
      const stopping = performance.now();
      await typecheck.dispose();
      // Its child was stopped too, not waited for: it sleeps for three seconds.
      expect(performance.now() - stopping).toBeLessThan(1_500);
      expect(leftovers()).toEqual([]);
    });

    it("when the checker fails", async () => {
      const logs: string[] = [];
      const mutants = mutantsOf(["src/mode.ts"]);
      const result = await startTypecheck(mutants, { cwd: typed, command: `node ${join(typed, "silent-tsc.mjs")}`, concurrency: 2, log: (message) => logs.push(message) }).judge(mutants);
      expect(result.errors.size).toBe(0);
      expect(logs.some((line) => line.startsWith("node ") && line.includes("silent-tsc.mjs listed no files for test/fixtures/typed/tsconfig.json"))).toBe(true);
      expect(leftovers()).toEqual([]);
    });
  });
});
