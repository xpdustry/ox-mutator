import { execFile, execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "pathe";
import { promisify } from "node:util";

import { describe, expect, it, onTestFinished, vi } from "vitest";

import { mutate } from "../src/mutate.ts";
import type { Report } from "../src/report.ts";

const basic = join(import.meta.dirname, "fixtures/basic");
const hang = join(import.meta.dirname, "fixtures/hang");
const restart = join(import.meta.dirname, "fixtures/restart");
const cli = join(import.meta.dirname, "../src/cli.ts");

const statuses = (report: Report) =>
  Object.fromEntries(report.mutants.map((mutant) => [`${mutant.line}:${mutant.column} ${mutant.original} -> ${mutant.replacement}`, mutant.status]));

describe("runs against a Vitest project", () => {
  it("registers the installed setup for every file and mutant in one shared worker", async () => {
    const root = join(import.meta.dirname, "..");
    mkdirSync(join(root, "test/.tmp"), { recursive: true });
    const cwd = mkdtempSync(join(root, "test/.tmp/installed-"));
    onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
    cpSync(basic, cwd, { recursive: true });
    const installed = join(cwd, "node_modules/ox-mutator");
    mkdirSync(installed, { recursive: true });
    cpSync(join(root, "package.json"), join(installed, "package.json"));
    cpSync(join(root, "bin"), join(installed, "bin"), { recursive: true });
    const run = promisify(execFile);
    if (process.versions.bun) {
      cpSync(join(root, "src"), join(installed, "src"), { recursive: true });
    } else {
      await run(process.execPath, [
        join(root, "node_modules/typescript/bin/tsc"), "-p", join(root, "tsconfig.build.json"), "--outDir", join(installed, "dist"),
      ]);
    }
    writeFileSync(join(cwd, "vitest.config.ts"), "export default { test: { isolate: false } };");
    writeFileSync(join(cwd, "src/hooks.test.ts"), `
      import { afterAll, expect, it } from "vitest";
      import { slug } from "./math.ts";
      it("does nothing", () => {});
      afterAll(() => expect(slug(" Hello ")).toBe("hello"));
    `);
    const { stdout, stderr } = await run(process.execPath, [
      join(installed, "bin/ox-mutator.js"), "--isolate", "-j", "1", "--no-typecheck", "--json", "--all",
      "-m", "src/config.ts,src/math.ts", "-t", "src/config.test.ts,src/math.test.ts,src/hooks.test.ts",
    ], { cwd, env: { ...process.env, OXM_DEBUG: "1" } });
    const report = JSON.parse(stdout) as Report;
    expect(report.tests).toBe(9);
    expect(report.summary).toMatchObject({ killed: 17, survived: 2, noCoverage: 0, static: 6, errors: 0 });
    expect(report.mutants.find((mutant) => mutant.original === "title.trim()")?.coveredBy).toEqual(["slugs"]);
    expect(stderr).toContain("21 test file runs, 6 of them for static mutants");
  });

  it("kills static mutants by re-evaluating the module, even in one shared worker", async () => {
    const report = await mutate({ cwd: basic, mutate: ["src/config.ts"], concurrency: 1 });
    const statics = report.mutants.filter((mutant) => mutant.static);
    // The array, the regex mutants and the boolean all run when the module loads.
    expect(statics.map((mutant) => mutant.mutator).sort()).toEqual(["ArrayDeclaration", "BooleanLiteral", "Regex", "Regex", "Regex", "Regex"]);
    expect(statics.map((mutant) => mutant.status)).toEqual(statics.map(() => "Killed"));
    expect(report.summary.score).toBe(100);
  });

  it("re-evaluates only script modules for static mutants, so JSON imports still load", async () => {
    const report = await mutate({ cwd: basic, mutate: ["src/messages.ts"], concurrency: 1 });
    expect(report.mutants.map((mutant) => [mutant.original, mutant.status, mutant.static])).toEqual([
      ['"Bye"', "Survived", true],
      ["`${labels.greeting}, ${name}`", "Killed", false],
    ]);
  });

  it("runs static mutants only with the test files that load their module", async () => {
    vi.stubEnv("OXM_DEBUG", "1");
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const logs: string[] = [];
    const report = await mutate({
      cwd: basic,
      mutate: ["src/config.ts"],
      testFiles: ["src/config.test.ts", "src/math.test.ts"],
      log: (message) => logs.push(message),
    });
    expect(report.summary.score).toBe(100);
    // Six static mutants, each with config.test.ts alone: math.test.ts never loads config.ts.
    expect(logs.filter((line) => line.includes("test file runs"))).toEqual(["debug: 6 test file runs, 6 of them for static mutants"]);
  });

  it("starts only the projects that hold the test files, loading the config once", async () => {
    const loads = globalThis as { oxmConfigLoads?: number };
    loads.oxmConfigLoads = 0;
    const report = await mutate({ cwd: join(import.meta.dirname, "fixtures/projects"), mutate: ["src/sum.ts"], typecheck: false });
    expect(report.summary).toMatchObject({ killed: report.summary.total, survived: 0 });
    // Once for the root and the one project left: no other project, no second bundle.
    expect(loads.oxmConfigLoads).toBe(1);
  });

  it("runs on Vitest 4.1, which loads the config again for each project", async () => {
    const loads = globalThis as { oxmConfigLoads?: number };
    loads.oxmConfigLoads = 0;
    const report = await mutate({ cwd: join(import.meta.dirname, "fixtures/vitest4"), mutate: ["src/sum.ts"], typecheck: false });
    expect(report.summary).toMatchObject({ killed: report.summary.total, survived: 0 });
    // The one project left gets the root's config instead of bundling it a second time.
    expect(loads.oxmConfigLoads).toBe(1);
  });

  it("skips static mutants with ignoreStatic", async () => {
    const report = await mutate({ cwd: basic, mutate: ["src/config.ts"], ignoreStatic: true });
    expect(report.summary.ignored).toBe(6);
  });

  it("runs only the covering tests and reports survivors with what covered them", async () => {
    const report = await mutate({ cwd: basic, mutate: ["src/math.ts"] });
    expect(report.testFiles).toEqual(["src/math.test.ts"]);
    const survivors = report.survivors.map((mutant) => `${mutant.original} -> ${mutant.replacement}`);
    // Boundary mutants of a clamp are equivalent: `value <= low` still returns `low`.
    expect(survivors).toEqual(["value < low -> value <= low", "value > high -> value >= high"]);
    expect(report.survivors[0]?.coveredBy).toEqual(["clamps below", "clamps above", "keeps values inside"]);
    expect(statuses(report)["9:31 sum += value -> sum -= value"]).toBe("Killed");
    expect(statuses(report)["13:48 title.trim().toLowerCase() -> title.trim()"]).toBe("Killed");
    expect(statuses(report)["13:48 title.trim() -> title"]).toBe("Killed");
  });

  it("tells how far each step is", async () => {
    const steps: string[] = [];
    await mutate({ cwd: basic, mutate: ["src/math.ts:13"], onProgress: ({ step, done, total }) => steps.push(`${step} ${done}/${total}`) });
    expect(steps).toEqual([
      "tests without mutants 0/1",
      "tests without mutants 1/1",
      "test files with mutants 0/2",
      "test files with mutants 1/2",
      "test files with mutants 2/2",
    ]);
  });

  it("honors --testFiles instead of discovering tests", async () => {
    const report = await mutate({ cwd: basic, mutate: ["src/math.ts"], testFiles: ["src/weak.test.ts"] });
    expect(report.testFiles).toEqual(["src/weak.test.ts"]);
    expect(report.tests).toBe(1);
    expect(new Set(report.mutants.flatMap((mutant) => mutant.coveredBy))).toEqual(new Set(["answers"]));
    // `slug` is never called by the weak test.
    expect(statuses(report)["13:48 title.trim() -> title"]).toBe("NoCoverage");
    expect(report.summary.score).toBeLessThan(50);
  });

  it("mutates only the requested lines", async () => {
    const report = await mutate({ cwd: basic, mutate: ["src/math.ts:13"] });
    expect(report.mutants.map((mutant) => [mutant.line, mutant.replacement])).toEqual([
      [13, "title.trim()"],
      [13, "title"],
    ]);
  });

  it("mutates only lines changed since a git ref", async () => {
    // Inside this repository, so the copy resolves ox-mutator's own Vitest.
    mkdirSync(join(import.meta.dirname, ".tmp"), { recursive: true });
    const repo = mkdtempSync(join(import.meta.dirname, ".tmp/since-"));
    onTestFinished(() => rmSync(repo, { recursive: true, force: true }));
    cpSync(basic, repo, { recursive: true });
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: repo });
    git("init", "-q");
    git("add", ".");
    git("commit", "-qm", "init");
    const math = join(repo, "src/math.ts");
    writeFileSync(math, readFileSync(math, "utf8").replace("title.trim().toLowerCase()", "title.toLowerCase().trim()"));
    const report = await mutate({ cwd: repo, since: "HEAD" });
    expect(report.testFiles).toEqual(["src/math.test.ts"]);
    expect(report.mutants.map((mutant) => [mutant.line, mutant.replacement, mutant.status])).toEqual([
      [13, "title.toLowerCase()", "Killed"],
      [13, "title", "Killed"],
    ]);
  });

  it("times out sync infinite loops through the in-module guard and async hangs through the test timeout", async () => {
    const started = performance.now();
    const report = await mutate({ cwd: basic, mutate: ["src/loop.ts"], timeout: 3_000 });
    const byMutant = statuses(report);
    // `count++` -> `count--` never ends: the guard in the instrumented code stops it.
    expect(byMutant["4:5 count++ -> count--"]).toBe("Timeout");
    // `isReady` saying false leaves the promise pending: the test times out.
    expect(byMutant["16:39 true -> false"]).toBe("Timeout");
    // Forcing `ready()` true changes nothing when it already is: the one survivor.
    expect(report.survivors.map((mutant) => `${mutant.original} -> ${mutant.replacement}`)).toEqual(["ready() -> true"]);
    expect(performance.now() - started).toBeLessThan(20_000);
  });

  it("restarts Vitest when a worker hangs outside instrumented code", async () => {
    const report = await mutate({ cwd: hang, mutate: ["src/flag.ts"], timeout: 1_000, log: () => undefined });
    expect(report.mutants.map((mutant) => [mutant.replacement, mutant.status])).toEqual([["false", "Timeout"]]);
  });

  it("runs the rest after a restart, instead of reporting it as survived", async () => {
    const logs: string[] = [];
    const report = await mutate({ cwd: restart, mutate: ["src/gate.ts"], concurrency: 1, timeout: 1_000, typecheck: false, log: (message) => logs.push(message) });
    expect(logs).toContain("a worker stopped responding; restarting Vitest with 1 worker(s) for 1 remaining test file runs");
    expect(statuses(report)).toEqual({ "1:21 true -> false": "Timeout", "2:40 count + 1 -> count - 1": "Killed" });
  });

  it("doesn't take a test slower than the timeout for a hang", async () => {
    const report = await mutate({ cwd: restart, mutate: ["src/sums.ts"], testFiles: ["src/sums.test.ts", "src/busy.test.ts"], concurrency: 1, timeout: 1_000, typecheck: false });
    expect(report.mutants.map((mutant) => mutant.status)).toEqual(["Killed", "Killed", "Killed"]);
  });

  it.each([1, 2])("reports a mutant whose worker dies as not run, and runs the others, with %i worker(s)", async (concurrency) => {
    const logs: string[] = [];
    const report = await mutate({ cwd: restart, mutate: ["src/sums.ts"], testFiles: ["src/dying.test.ts"], concurrency, typecheck: false, log: (message) => logs.push(message) });
    // Half the workers from then on: what kills one is most often a lack of memory.
    expect(logs.find((line) => line.startsWith("a worker died"))).toContain("restarting Vitest with 1 worker(s)");
    expect(report.mutants.map((mutant) => mutant.status)).toEqual(["NotRun", "Killed", "Killed"]);
    expect(report.summary).toMatchObject({ notRun: 1, killed: 2, survived: 0, score: 100 });
  });

  it.each([[2, false], [1, true]])("tells a mutant whose worker dies from one that hangs beside it, with %i worker(s) and isolate %s", async (concurrency, isolate) => {
    const done: string[] = [];
    const report = await mutate({ cwd: restart, mutate: ["src/gate.ts:1", "src/sums.ts:1"], testFiles: ["src/gate.test.ts", "src/dying.test.ts"], concurrency, isolate, timeout: 1_000, typecheck: false, onProgress: (progress) => done.push(`${progress.done}/${progress.total}`) });
    expect(report.mutants.map((mutant) => [mutant.replacement, mutant.status])).toEqual([["false", "Timeout"], ["a - b", "NotRun"]]);
    expect(done.at(-1)).toBe("2/2");
  });

  it("keeps the unhandled errors of a run that stalls", async () => {
    const report = await mutate({ cwd: restart, mutate: ["src/gate.ts:1", "src/sums.ts:1"], testFiles: ["src/gate.test.ts", "src/rejecting.test.ts"], concurrency: 2, timeout: 1_000, typecheck: false });
    expect(report.mutants.map((mutant) => [mutant.replacement, mutant.status])).toEqual([["false", "Timeout"], ["a - b", "Killed"]]);
  });

  it("runs every mutant in a project that bails at the first failure", async () => {
    const report = await mutate({ cwd: restart, config: "vitest.bail.config.ts", mutate: ["src/sums.ts"], testFiles: ["src/sums.test.ts"], concurrency: 1, typecheck: false });
    expect(report.mutants.map((mutant) => mutant.status)).toEqual(["Killed", "Killed", "Killed"]);
  });

  it("measures a slow test in each project that runs it", async () => {
    const report = await mutate({ cwd: restart, config: "vitest.projects.config.ts", mutate: ["src/sums.ts:1"], testFiles: ["src/busy.test.ts"], concurrency: 2, timeout: 1_000, typecheck: false });
    // The test accepts any number: a timeout would be a false one.
    expect(report.mutants.map((mutant) => mutant.status)).toEqual(["Survived"]);
  });

  it("exits after a hang in a project that runs its tests in threads", async () => {
    const { stdout } = await promisify(execFile)(process.execPath, [cli, "--cwd", restart, "-c", "vitest.threads.config.ts", "-m", "src/gate.ts:1", "--timeout", "1000", "--no-typecheck", "--json"], { timeout: 15_000 });
    expect(JSON.parse(stdout).summary.timeout).toBe(1);
  }, 20_000);

  it("exits 2 when some mutants weren't run", async () => {
    const died = promisify(execFile)(process.execPath, [cli, "--cwd", restart, "-m", "src/sums.ts", "-t", "src/dying.test.ts", "--no-typecheck"]);
    await expect(died).rejects.toMatchObject({ code: 2, stdout: expect.stringContaining("NotRun     src/sums.ts:1") });
  });

  it("exits after a worker hangs outside instrumented code, leaving no spinning worker behind", async () => {
    // A worker left spinning keeps the CLI alive past its report.
    const { stdout } = await promisify(execFile)(process.execPath, [cli, "--cwd", hang, "--mutate", "src/flag.ts", "--timeout", "1000", "--no-typecheck", "--json"], { timeout: 15_000 });
    expect(JSON.parse(stdout).summary.timeout).toBe(1);
  }, 20_000);

  it("refuses to run when the tests fail without mutants, leaving no temporary files", async () => {
    // Its own temporary folder: the type check, started beside the tests, must clean up too.
    const temporary = mkdtempSync(join(tmpdir(), "oxm-baseline-"));
    // os.tmpdir() reads TMPDIR on POSIX, TEMP and TMP on Windows.
    for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, temporary);
    onTestFinished(() => {
      vi.unstubAllEnvs();
      rmSync(temporary, { recursive: true, force: true });
    });
    await expect(mutate({ cwd: basic, mutate: ["src/math.ts"], testFiles: ["src/broken.test.ts"] })).rejects.toThrow(
      /fail without mutants:\n {2}expects the wrong thing/u,
    );
    expect(readdirSync(temporary)).toEqual([]);
  });

  it("refuses test files outside every project", async () => {
    await expect(mutate({ cwd: hang, mutate: ["src/flag.ts"], testFiles: ["src/flag.ts"] })).rejects.toThrow(/not a test file/u);
  });
});

describe("survivor type checking", () => {
  const typed = join(import.meta.dirname, "fixtures/typed");

  it("collects runtime coverage alongside Vitest type tests", async () => {
    const report = await mutate({
      cwd: typed,
      mutate: ["src/mode.ts:6"],
      testFiles: ["src/mode.test.ts", "src/mode.test-d.ts"],
      typecheck: false,
    });
    expect(report.tests).toBe(4);
    expect(report.mutants).toContainEqual(expect.objectContaining({ status: "Killed", coveredBy: ["labels fast as quick"] }));
  });

  it("turns survivors the project's checker rejects into compile errors, left out of the score", async () => {
    const report = await mutate({ cwd: typed, mutate: ["src/mode.ts"] });
    const compileErrors = report.mutants.filter((mutant) => mutant.status === "CompileError");
    expect(compileErrors.map((mutant) => [mutant.original, mutant.replacement])).toEqual([['"slow"', '""']]);
    expect(compileErrors[0]?.compileError).toMatch(/TS2322/u);
    expect(report.summary).toMatchObject({ compileErrors: 1, survived: 6, killed: 9, noCoverage: 1 });
    expect(report.summary.score).toBe(56.25);
    // A compiling survivor stays a gap.
    expect(report.survivors.map((mutant) => mutant.replacement)).toContain("fast");
    // Killed beats CompileError: `"fast" -> ""` doesn't compile either, but a test caught it.
    expect(report.mutants.filter((mutant) => mutant.original === '"fast"' && mutant.line === 4).map((mutant) => mutant.status)).toEqual(["Killed"]);
  });

  it("stops a checker still running when the mutants' tests start, then checks the survivors", async () => {
    const report = await mutate({ cwd: typed, mutate: ["src/mode.ts"], typecheck: `node ${join(typed, "slow-tsc.mjs")}` });
    expect(report.summary.compileErrors).toBe(1);
    // The second run, after the tests, waits two seconds again.
    expect(report.timings.typecheck).toBeGreaterThan(1_500);
  });

  it("keeps survivors that only trip lint checks, such as unreachable code", async () => {
    const report = await mutate({ cwd: typed, mutate: ["src/mode.ts:11"] });
    const capped = report.mutants.find((mutant) => mutant.original === "asked > limit" && mutant.replacement === "true");
    expect(capped?.status).toBe("Survived");
  });

  it("can be turned off", async () => {
    const report = await mutate({ cwd: typed, mutate: ["src/mode.ts"], typecheck: false });
    expect(report.summary.compileErrors).toBe(0);
    expect(report.timings.typecheck).toBe(0);
  });

  it("leaves survivors outside any tsconfig project unchecked", async () => {
    // The basic fixture sits under this repository's tsconfig, which excludes it.
    const report = await mutate({ cwd: basic, mutate: ["src/math.ts"] });
    expect(report.summary).toMatchObject({ survived: 2, compileErrors: 0 });
  });
});

describe("Effect", () => {
  const effect = join(import.meta.dirname, "fixtures/effect");

  it("kills failures, steps, guards, combinators and predicates, and surfaces the untested timeout", async () => {
    const report = await mutate({ cwd: effect, mutate: ["src/accounts.ts"] });
    const effects = report.mutants.filter((mutant) => mutant.mutator.startsWith("Effect"));
    expect(effects.map((mutant) => [mutant.mutator, mutant.original, mutant.status])).toEqual([
      ["EffectFailure", "yield* new Overdrawn({ balance })", "Killed"],
      ["EffectCombinator", 'Effect.catchTag("Overdrawn", () => Effect.succeed(balance))', "Killed"],
      ["EffectGuard", "Option.isSome", "Killed"],
      ["EffectPredicate", "Option.isSome", "Killed"],
      ["EffectCombinator", 'Effect.timeout("1 second")', "Survived"],
      ["EffectStep", "yield* Effect.sync(() => entries.push(amount))", "Killed"],
      ["EffectFailure", "Effect.fail(new Missing())", "Killed"],
    ]);
    // Tags, span names and log lines aren't mutated.
    expect(report.mutants.map((mutant) => mutant.original)).not.toContain('"withdrawing"');
    expect(report.mutants.map((mutant) => mutant.original)).not.toContain('"Accounts.withdraw"');
  });

  it("skips the Effect mutators with --no-effect", async () => {
    const run = promisify(execFile);
    const { stdout } = await run(process.execPath, [cli, "--cwd", effect, "--mutate", "src/accounts.ts", "--no-effect", "--json", "--all"]);
    const report = JSON.parse(stdout) as Report;
    expect(report.mutants.filter((mutant) => mutant.mutator.startsWith("Effect"))).toEqual([]);
    expect(report.summary.total).toBe(9);
  });
});

describe("cli", () => {
  const run = promisify(execFile);

  it("prints a JSON report agents can read", async () => {
    const { stdout } = await run(process.execPath, [cli, "--cwd", basic, "--mutate", "src/math.ts", "--json"]);
    const report = JSON.parse(stdout) as Report;
    expect(report).toMatchObject({ tool: "ox-mutator", schemaVersion: 1, testFiles: ["src/math.test.ts"] });
    expect(report.summary).toMatchObject({ total: 13, killed: 11, survived: 2, noCoverage: 0 });
    expect(report.summary.score).toBe(84.62);
    expect(typeof report.wallTimeMs).toBe("number");
    expect(report.survivors[0]).toEqual({
      id: 4,
      file: "src/math.ts",
      line: 2,
      column: 7,
      mutator: "EqualityOperator",
      original: "value < low",
      replacement: "value <= low",
      status: "Survived",
      static: false,
      coveredBy: ["clamps below", "clamps above", "keeps values inside"],
    });
    expect("mutants" in report).toBe(false);
  });

  it("exits 1 below --min-score and 2 on bad input", async () => {
    const below = run(process.execPath, [cli, "--cwd", basic, "--mutate", "src/math.ts", "--min-score", "95"]);
    await expect(below).rejects.toMatchObject({ code: 1 });
    await expect(run(process.execPath, [cli, "--cwd", basic])).rejects.toMatchObject({ code: 2 });
  });
});
