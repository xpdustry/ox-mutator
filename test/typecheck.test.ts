import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, normalize } from "pathe";

import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { generateMutants, type Mutant } from "../src/generate.ts";
import { findChecker, startTypecheck, typecheckSurvivors } from "../src/typecheck.ts";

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
    // The batch, each of the three, then the project unmutated; the errors are in the importer.
    expect(result.runs).toBe(5);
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

  describe("in a project of its own", () => {
    const tsc = `node "${join(import.meta.dirname, "../node_modules/typescript/bin/tsc")}"`;
    let repository = "";
    beforeEach(() => {
      // The long path git reports: Windows runners have TEMP as a short 8.3 path (RUNNER~1).
      repository = normalize(realpathSync.native(mkdtempSync(join(tmpdir(), "oxm-project-"))));
      execFileSync("git", ["init", "-q"], { cwd: repository });
      return () => rmSync(repository, { recursive: true, force: true });
    });
    /** Writes the project, then checks the mutants of its sources, but `broken.ts`, whose replacement is in `replacements`. */
    const check = async (tsconfig: object, sources: Record<string, string>, replacements: ReadonlyArray<string>, command = tsc) => {
      mkdirSync(join(repository, "src"));
      const compilerOptions = { target: "es2024", module: "nodenext", strict: true, noEmit: true, types: [], ...("compilerOptions" in tsconfig ? (tsconfig.compilerOptions as object) : {}) };
      writeFileSync(join(repository, "tsconfig.json"), JSON.stringify({ include: ["src"], ...tsconfig, compilerOptions }));
      const mutants: Mutant[] = [];
      for (const [name, source] of Object.entries(sources)) {
        const path = join(repository, "src", name);
        writeFileSync(path, source);
        if (name !== "broken.ts") mutants.push(...generateMutants(path, source, { firstId: mutants.length + 1 }));
      }
      const chosen = mutants.filter((mutant) => replacements.includes(mutant.replacement)).map((mutant, index) => ({ ...mutant, id: index + 1 }));
      expect(chosen.map((mutant) => mutant.replacement)).toEqual(replacements);
      const logs: string[] = [];
      const result = await typecheckSurvivors(chosen, { cwd: repository, command, concurrency: 1, log: (line) => logs.push(line) });
      const errors = Object.fromEntries([...result.errors].map(([id, error]) => [chosen[id - 1]?.replacement, /TS\d+/u.exec(error)?.[0]]));
      return { errors, checked: result.checked, runs: result.runs, logs };
    };
    const unparsed = "export function* first(on: boolean) {\n  return on || !(yield* [1]);\n}\n";
    // A script, not a module, can't be cloned: its mutants get runs of their own.
    const script = "const next = (count: number): number => count + 1;\n";
    const mode = 'export const mode = (): "slow" => "slow";\n';

    it("says a project has type errors of its own and leaves its survivors unchecked, even when a mutant doesn't parse", async () => {
      const { errors, checked, runs, logs } = await check({}, { "a.ts": unparsed, "script.ts": script, "broken.ts": 'export const broken: number = "one";\n' }, ["yield* [1]", "count - 1"]);
      expect(errors).toEqual({});
      expect(checked).toBe(0);
      // The batch, again without the mutant that doesn't parse, then the project unmutated: no survivor gets a run.
      expect(runs).toBe(3);
      expect(logs).toEqual([expect.stringMatching(/^warning: tsconfig\.json doesn't type check without mutants \(1 errors from .*, such as src\/broken\.ts: TS2322: .*\); its survivors are not type checked$/u)]);
    });

    it("leaves survivors unchecked for the project's own declaration errors too", async () => {
      // Checkers only look for these once there are no type errors, so a run with clones hides them.
      const { errors, checked } = await check({ compilerOptions: { declaration: true } }, { "script.ts": script, "mode.ts": mode, "broken.ts": "export const value = new class { private x = 1; };\n" }, ["count - 1", '""']);
      expect(errors).toEqual({});
      expect(checked).toBe(0);
    });

    it("checks the types of a batch past an excluded file whose clone doesn't parse", async () => {
      // `include` still matches the clones of a file `exclude` names. It exports nothing: a check
      // module would import it back into the project.
      const excluded = unparsed.replace("export function*", 'import "./b.js";\nfunction*');
      const { errors, checked, runs } = await check({ exclude: ["src/a.ts"] }, { "a.ts": excluded, "b.ts": mode }, ["yield* [1]", '""']);
      expect(errors).toEqual({ '""': "TS2322" });
      expect(checked).toBe(1);
      expect(runs).toBe(2);
    });

    it("checks survivors one at a time when the batch stops early for no mutant's fault", async () => {
      const { errors, checked, runs } = await check({}, { "b.ts": mode }, ['""'], `node "${join(typed, "stopping-tsc.mjs")}"`);
      expect(errors).toEqual({ '""': "TS2322" });
      expect(checked).toBe(1);
      // The batch, the project unmutated, the survivor, then its errors against the project's again.
      expect(runs).toBe(4);
    });

    it.skipIf(process.platform === "win32")("checks each package with the checker it installs", async () => {
      const compiler = join(import.meta.dirname, "../node_modules/typescript/bin/tsc");
      const mutants: Mutant[] = [];
      for (const [name, extra] of [["a", "--badOption"], ["b", ""]] as const) {
        const bin = join(repository, name, "node_modules/.bin");
        mkdirSync(bin, { recursive: true });
        writeFileSync(join(bin, "tsc"), `#!/bin/sh\nexec "${process.execPath}" "${compiler}" "$@" ${extra}\n`, { mode: 0o755 });
        writeFileSync(join(repository, name, "tsconfig.json"), JSON.stringify({ include: ["*.ts"], compilerOptions: { target: "es2024", module: "nodenext", strict: true, types: [] } }));
        const file = join(repository, name, "mode.ts");
        writeFileSync(file, mode);
        mutants.push(...generateMutants(file, mode, { firstId: mutants.length + 1 }).filter((mutant) => mutant.replacement === '""'));
      }
      writeFileSync(join(repository, ".gitignore"), "node_modules\n");
      const { errors, checked } = await typecheckSurvivors(mutants, { cwd: repository, concurrency: 1, log: () => undefined });
      // Only a's checker doesn't know the option it is given.
      expect(checked).toBe(1);
      expect([...errors.values()]).toEqual([expect.stringContaining("b/mode.ts: TS2322")]);
    });

    it("doesn't count survivors as checked when the project's own syntax errors hide the types", async () => {
      const { errors, checked, runs, logs } = await check({}, { "b.ts": mode, "broken.ts": "export const = 1;\n" }, ['""']);
      expect(errors).toEqual({});
      expect(checked).toBe(0);
      expect(runs).toBe(2);
      expect(logs.some((line) => line.includes("tsconfig.json doesn't type check without mutants") && line.includes("such as src/broken.ts"))).toBe(true);
    });

    it.each([
      ["beside a module", { "b.ts": mode }, ['""', '""']],
      ["alone", {}, ['""']],
    ])("doesn't count a script %s as checked either", async (_, modules, replacements) => {
      const sources = { ...modules, "script.ts": 'const speed = (): "slow" => "slow";\n', "broken.ts": "export const = 1;\n" };
      const { errors, checked, runs } = await check({}, sources, replacements);
      expect(errors).toEqual({});
      expect(checked).toBe(0);
      expect(runs).toBe(2);
    });

    it("checks survivors one at a time in a project that lists its files", async () => {
      // `files` holds no clone nor probe: a missing probe error says nothing there.
      const { errors, checked } = await check({ include: undefined, files: ["src/b.ts"] }, { "b.ts": mode }, ['""']);
      expect(errors).toEqual({ '""': "TS2322" });
      expect(checked).toBe(1);
    });
  });
});

describe("findChecker", () => {
  const install = (...bins: string[]) => {
    const top = mkdtempSync(join(tmpdir(), "oxm-checkers-"));
    onTestFinished(() => rmSync(top, { recursive: true, force: true }));
    for (const bin of bins) {
      mkdirSync(join(top, bin, ".."), { recursive: true });
      writeFileSync(join(top, bin), "");
    }
    return { top, find: (command?: string) => findChecker(join(top, "packages/panel"), top, command)?.map((word) => word.replace(`${top}/`, "")) };
  };

  it("prefers a native checker at the root to a package's own tsc", () => {
    expect(install("node_modules/.bin/tsrs", "packages/panel/node_modules/.bin/tsc").find()).toEqual(["node_modules/.bin/tsrs"]);
  });

  it("prefers the nearest of the same checker", () => {
    expect(install("node_modules/.bin/tsc", "packages/panel/node_modules/.bin/tsc").find()).toEqual(["packages/panel/node_modules/.bin/tsc"]);
  });

  it("takes the nearest of the command it's given, from PATH without one", () => {
    const { find } = install("node_modules/.bin/tsrs", "node_modules/.bin/tsc", "packages/panel/node_modules/.bin/tsc");
    expect(find("tsc --strict")).toEqual(["packages/panel/node_modules/.bin/tsc", "--strict"]);
    expect(find("mytsc")).toEqual(["mytsc"]);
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
