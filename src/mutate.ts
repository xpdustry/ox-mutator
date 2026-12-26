import { readFileSync } from "node:fs";
import { dirname, relative, resolve } from "pathe";

import { defaultConcurrency } from "./concurrency.ts";
import { changedSince } from "./diff.ts";
import { loadEffectApi } from "./effect.ts";
import { generateMutants, type Mutant } from "./generate.ts";
import type { MutatorName } from "./mutators/index.ts";
import type { Progress } from "./progress.ts";
import { buildReport, type Report } from "./report.ts";
import { discoverTestFiles, findConfig, intersectChanges, resolveTestFiles, selectFiles, type Selection } from "./select.ts";
import { startTypecheck } from "./typecheck.ts";
import { ConfigError, runMutants, type MutantResult } from "./vitest/runner.ts";

export interface MutateOptions {
  /** Directory the other paths are relative to. Defaults to `process.cwd()`. */
  readonly cwd?: string | undefined;
  /** Files or globs to mutate, each optionally with `:line` or `:start-end`. */
  readonly mutate?: ReadonlyArray<string> | undefined;
  /** Only mutate lines changed since this git ref (working tree and untracked files included). */
  readonly since?: string | undefined;
  /** Test files or globs to run; discovered from the mutated files when omitted. */
  readonly testFiles?: ReadonlyArray<string> | undefined;
  /** The Vitest config; the nearest `vitest.config.*` / `vite.config.*` when omitted. */
  readonly config?: string | undefined;
  /** The longest a mutant's test may run, in ms. */
  readonly timeout?: number | undefined;
  /** A mutant's test may take this many times its baseline duration (+500 ms, at least 1 s), up to `timeout`. */
  readonly timeoutFactor?: number | undefined;
  /** Vitest workers; as many as cores and free memory allow when omitted. */
  readonly concurrency?: number | undefined;
  readonly ignoreStatic?: boolean | undefined;
  /** Keep the project's `isolate` setting instead of sharing warm workers. */
  readonly isolate?: boolean | undefined;
  readonly mutators?: ReadonlySet<MutatorName> | undefined;
  /** Type check survivors (default), with this command (such as `effect-tsgo tsrs`), or not at all. */
  readonly typecheck?: boolean | string | undefined;
  /** Only list the mutants, without running tests. */
  readonly dryRun?: boolean | undefined;
  readonly log?: ((message: string) => void) | undefined;
  /** Called as test files finish, and as survivors are type checked. */
  readonly onProgress?: ((progress: Progress) => void) | undefined;
}

export const DEFAULT_TIMEOUT = 10_000;
export const DEFAULT_TIMEOUT_FACTOR = 5;

/** Generates mutants for the selected files and runs them against their tests. */
/** The statuses a type check can turn into `CompileError`: what the tests left standing. */
const mayCompileError = (mutant: MutantResult): boolean => mutant.status === "Survived" || mutant.status === "NoCoverage";

const EFFECT_IMPORT = /\bfrom\s*["']effect(?:\/[^"']*)?["']/u;

export const mutate = async (options: MutateOptions): Promise<Report> => {
  const started = performance.now();
  const cwd = resolve(options.cwd ?? process.cwd());
  const log = options.log ?? (() => undefined);
  if ((options.mutate === undefined || options.mutate.length === 0) && options.since === undefined) {
    throw new ConfigError("nothing to mutate: pass --mutate <file|glob> or --since <ref>");
  }

  let selection: Selection | undefined =
    options.mutate !== undefined && options.mutate.length > 0 ? await selectFiles(cwd, options.mutate) : undefined;
  if (options.since !== undefined) selection = intersectChanges(cwd, selection, changedSince(cwd, options.since));
  if (selection === undefined) throw new ConfigError("nothing to mutate");

  const config = options.config === undefined ? findConfig(cwd) : resolve(cwd, options.config);
  const root = config === undefined ? cwd : dirname(config);
  const selected = [...selection].sort(([one], [other]) => one.localeCompare(other)).map(([file, lines]) => ({ file, lines, source: readFileSync(file, "utf8") }));
  // Effect mutators only name exports the project's Effect has: `Effect.unless` left in 4. Loading
  // it takes a while, so only when a file imports it.
  const effectApi = selected.some(({ source }) => EFFECT_IMPORT.test(source)) ? await loadEffectApi(root) : undefined;

  const sources = new Map<string, string>();
  const mutants: Mutant[] = [];
  for (const { file, lines, source } of selected) {
    const generated = generateMutants(file, source, {
      lines: lines === "all" ? undefined : lines,
      mutators: options.mutators,
      firstId: mutants.length + 1,
      effectApi,
    });
    if (generated.length === 0) continue;
    sources.set(file, source);
    mutants.push(...generated);
  }
  const generation = performance.now() - started;

  const base = { cwd, root, config, mutants, sources, started, generation };
  if (mutants.length === 0 || options.dryRun === true) {
    return buildReport({ ...base, results: mutants.map((mutant) => ({ ...mutant, status: "Pending" as const, static: false, coveredBy: [] })), testFiles: [], tests: 0 });
  }

  const testFiles =
    options.testFiles !== undefined && options.testFiles.length > 0
      ? await resolveTestFiles(cwd, options.testFiles)
      : await discoverTestFiles(root, [...sources.keys()]);
  if (testFiles.length === 0) {
    throw new ConfigError(`no tests found for ${[...sources.keys()].map((file) => relative(cwd, file)).join(", ")}: pass --testFiles`);
  }
  const { workers, reason } = options.concurrency === undefined ? defaultConcurrency() : { workers: options.concurrency, reason: undefined };
  const concurrency = Math.max(1, workers);
  log(`${mutants.length} mutants in ${sources.size} file(s), ${testFiles.length} test file(s), ${concurrency} worker(s)${reason === undefined ? "" : ` (${reason})`}`);

  const typecheckOptions = { cwd: root, command: typeof options.typecheck === "string" ? options.typecheck : undefined, concurrency, log, onProgress: options.onProgress };
  // The batched type check starts now, beside the tests' startup and coverage: it covers every
  // mutant, as any may survive, but only survivors get its verdicts.
  const typecheck = options.typecheck === false ? undefined : startTypecheck(mutants, typecheckOptions);
  let result: Awaited<ReturnType<typeof runMutants>>;
  try {
    result = await runMutants({
      root,
      config: config ?? false,
      testFiles,
      mutants,
      sources,
      timeout: options.timeout ?? DEFAULT_TIMEOUT,
      timeoutFactor: options.timeoutFactor ?? DEFAULT_TIMEOUT_FACTOR,
      concurrency,
      ignoreStatic: options.ignoreStatic ?? false,
      isolate: options.isolate ?? false,
      log,
      onMutating: () => typecheck?.makeRoom(),
      onProgress: options.onProgress,
    });
  } catch (error) {
    await typecheck?.dispose();
    throw error;
  }

  // Survivors that don't compile are no test gaps: only they (and uncovered mutants, gaps too) are
  // judged, never the killed, even though the check started before the tests told them apart.
  let results: ReadonlyArray<MutantResult> = result.mutants;
  let typecheckTime = 0;
  if (typecheck !== undefined) {
    // From here on, the time it adds: what the tests' own run didn't hide.
    const typecheckStarted = performance.now();
    const survivors = results.filter(mayCompileError);
    const checked = await typecheck.judge(survivors);
    if (checked.skipped !== undefined && survivors.length > 0) log(`survivors not type checked: ${checked.skipped}`);
    else if (checked.checker !== undefined && checked.checked > 0) {
      log(`${checked.checker}: ${checked.errors.size} of ${checked.checked} survivors don't compile`);
    }
    results = results.map((mutant) => {
      const error = checked.errors.get(mutant.id);
      return error === undefined ? mutant : { ...mutant, status: "CompileError" as const, compileError: error };
    });
    typecheckTime = performance.now() - typecheckStarted;
  }
  return buildReport({
    ...base,
    results,
    testFiles,
    tests: result.tests,
    timings: { ...result.timings, typecheck: typecheckTime },
  });
};
