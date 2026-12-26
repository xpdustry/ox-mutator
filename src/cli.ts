import { parseArgs } from "node:util";

import { EFFECT_MUTATORS, isMutatorName, MUTATOR_NAMES, type MutatorName } from "./mutators/index.ts";
import { DEFAULT_TIMEOUT, DEFAULT_TIMEOUT_FACTOR, mutate } from "./mutate.ts";
import { showProgress } from "./progress.ts";
import { formatHuman, formatJson } from "./report.ts";

const USAGE = `Usage: ox-mutator [options]

Mutation testing for TypeScript and Vitest.

What to mutate (at least one):
  -m, --mutate <spec>       File or glob, optionally with :line or :start-end.
                            Comma-separated or repeated.
  -s, --since <ref>         Only lines changed since a git ref (e.g. HEAD, origin/main),
                            uncommitted and untracked files included.

Tests:
  -t, --testFiles <files>   Test files or globs to run. Comma-separated or repeated.
                            Default: co-located X.test.* / X.spec.*, else tests importing X.
  -c, --config <file>       Vitest config. Default: nearest vitest.config.* / vite.config.*.
      --cwd <dir>           Directory to resolve paths from. Default: current directory.

Run:
      --timeout <ms>        Per-mutant timeout cap, or twice the test's own time if longer.
                            Default: ${DEFAULT_TIMEOUT}.
      --timeout-factor <n>  Each mutant's tests may take n x their baseline time
                            (+500 ms, at least 1 s), up to --timeout. Default: ${DEFAULT_TIMEOUT_FACTOR}.
  -j, --concurrency <n>     Vitest workers. Default: CPU count - 1, fewer when memory is short.
      --ignore-static       Skip mutants reached while modules load.
      --isolate             Keep the project's isolate setting (slower, fresh modules per file).
      --no-effect           Skip the Effect mutators (EffectFailure, EffectStep, …).
      --no-typecheck        Don't type check survivors.
      --typecheck-cmd <cmd> Type checker for survivors, such as "effect-tsgo tsrs".
                            Default: tsrs, tsgo or tsc from node_modules/.bin.
      --mutators <names>    Only these mutators. Comma-separated.
      --exclude-mutators <names>
      --dry-run             List mutants without running tests.

Output:
      --json                Print the JSON report.
      --all                 List every mutant, not only survivors.
      --min-score <pct>     Exit 1 when the mutation score is below this.
  -h, --help

Exit codes: 0 done, 1 score below --min-score, 2 bad config, failing baseline tests
or mutants whose tests never finished.
Mutators: ${MUTATOR_NAMES.join(", ")}`;

const list = (values: ReadonlyArray<string> | undefined): string[] =>
  (values ?? []).flatMap((value) => value.split(",")).map((value) => value.trim()).filter((value) => value !== "");

const number = (name: string, value: string | undefined): number | undefined => {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) throw new Error(`--${name} must be a non-negative number, got ${value}`);
  return parsed;
};

const mutatorSet = (names: ReadonlyArray<string>): Set<MutatorName> => {
  const unknown = names.filter((name) => !isMutatorName(name));
  if (unknown.length > 0) throw new Error(`unknown mutator(s): ${unknown.join(", ")}. Known: ${MUTATOR_NAMES.join(", ")}`);
  return new Set(names.filter(isMutatorName));
};

const main = async (): Promise<number> => {
  const { values } = parseArgs({
    allowPositionals: false,
    options: {
      mutate: { type: "string", short: "m", multiple: true },
      since: { type: "string", short: "s" },
      testFiles: { type: "string", short: "t", multiple: true },
      "test-files": { type: "string", multiple: true },
      config: { type: "string", short: "c" },
      cwd: { type: "string" },
      timeout: { type: "string" },
      "timeout-factor": { type: "string" },
      concurrency: { type: "string", short: "j" },
      "ignore-static": { type: "boolean" },
      ignoreStatic: { type: "boolean" },
      isolate: { type: "boolean" },
      mutators: { type: "string", multiple: true },
      "exclude-mutators": { type: "string", multiple: true },
      "dry-run": { type: "boolean" },
      "no-effect": { type: "boolean" },
      "no-typecheck": { type: "boolean" },
      "typecheck-cmd": { type: "string" },
      json: { type: "boolean" },
      all: { type: "boolean" },
      "min-score": { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help === true) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  const only = list(values.mutators);
  const excluded = mutatorSet(list(values["exclude-mutators"]));
  const enabled = only.length > 0 ? mutatorSet(only) : new Set(MUTATOR_NAMES);
  for (const name of excluded) enabled.delete(name);
  if (values["no-effect"] === true) for (const name of EFFECT_MUTATORS) enabled.delete(name);
  const minScore = number("min-score", values["min-score"]);
  const json = values.json === true;
  const progress = showProgress(process.stderr);
  // Interrupted too: nothing of the line may stay in front of the prompt.
  process.once("exit", progress.stop);
  const { log } = progress;

  const report = await mutate({
    cwd: values.cwd,
    mutate: list(values.mutate),
    since: values.since,
    testFiles: list([...(values.testFiles ?? []), ...(values["test-files"] ?? [])]),
    config: values.config,
    timeout: number("timeout", values.timeout),
    timeoutFactor: number("timeout-factor", values["timeout-factor"]),
    concurrency: number("concurrency", values.concurrency),
    ignoreStatic: values["ignore-static"] === true || values.ignoreStatic === true,
    isolate: values.isolate === true,
    mutators: enabled.size === MUTATOR_NAMES.length ? undefined : enabled,
    dryRun: values["dry-run"] === true,
    typecheck: values["no-typecheck"] === true ? false : (values["typecheck-cmd"] ?? true),
    log,
    onProgress: progress.update,
  }).finally(progress.stop);
  const all = values.all === true || values["dry-run"] === true;
  process.stdout.write(`${json ? formatJson(report, all) : formatHuman(report, all, process.stdout.isTTY)}\n`);
  if (report.summary.notRun > 0) {
    log(`the tests of ${report.summary.notRun} mutants never finished, so the score leaves them out`);
    return 2;
  }
  if (minScore !== undefined && report.summary.score !== null && report.summary.score < minScore) {
    log(`mutation score ${report.summary.score}% is below --min-score ${minScore}%`);
    return 1;
  }
  return 0;
};

// Interrupted, exit as usual so temporary mirrors and configs are removed on the way out.
process.once("SIGINT", () => process.exit(130));
process.once("SIGTERM", () => process.exit(143));

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    process.stderr.write(`ox-mutator: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
  },
);
