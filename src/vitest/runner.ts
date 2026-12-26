import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { extname, isAbsolute, join, normalize } from "pathe";
import { fileURLToPath, pathToFileURL } from "node:url";

import type { TestCase, TestModule, TestSpecification, Vitest } from "vitest/node";

import type { Mutant } from "../generate.ts";
import { instrument } from "../instrument.ts";
import { killChildren } from "../processes.ts";
import type { Progress } from "../progress.ts";
import { oxMutatorPlugin, type Copy } from "./plugin.ts";
import { projectsFor } from "./projects.ts";
import { COPY_PARAM, META_KEY, TIMEOUT_MESSAGE, type CoverageMeta, type FileCoverageMeta } from "./protocol.ts";

/**
 * `CompileError`: a survivor the type checker rules out, so no test gap.
 * `NotRun`: its tests never finished, so nothing is known about it.
 */
export type MutantStatus = "Killed" | "Survived" | "Timeout" | "NoCoverage" | "NotRun" | "Ignored" | "Error" | "CompileError";

export interface MutantResult extends Mutant {
  readonly status: MutantStatus;
  /** Reached while modules were evaluated: needs fresh modules to apply. */
  readonly static: boolean;
  /** Full names of the tests that reach the mutant. */
  readonly coveredBy: ReadonlyArray<string>;
  /** The first failing test, for killed mutants. */
  readonly killedBy?: string | undefined;
  /** The type checker's first error, for compile errors. */
  readonly compileError?: string | undefined;
}

export interface RunnerOptions {
  /** The Vitest root: the directory of the config, or the target directory. */
  readonly root: string;
  /** The Vitest config file, or `false` for none. */
  readonly config: string | false;
  readonly testFiles: ReadonlyArray<string>;
  readonly mutants: ReadonlyArray<Mutant>;
  /** Source of each mutated file, as the mutants were generated from. */
  readonly sources: ReadonlyMap<string, string>;
  /** The longest a mutant's test may run, in ms. */
  readonly timeout: number;
  /** A mutant's test may take this many times its baseline duration (plus 500 ms, at least 1 s). */
  readonly timeoutFactor: number;
  readonly concurrency: number;
  readonly ignoreStatic: boolean;
  readonly isolate: boolean;
  readonly log: (message: string) => void;
  /** Called as the mutants' tests start, after the coverage pass. */
  readonly onMutating?: (() => void) | undefined;
  readonly onProgress?: ((progress: Progress) => void) | undefined;
}

export interface RunnerResult {
  readonly mutants: ReadonlyArray<MutantResult>;
  readonly tests: number;
  readonly timings: { readonly startup: number; readonly coverage: number; readonly mutation: number };
}

export class BaselineError extends Error {
  override readonly name = "BaselineError";
}

export class ConfigError extends Error {
  override readonly name = "ConfigError";
}

/** The setup file next to this module, `.ts` from source and `.js` once built. */
const SETUP_FILE = normalize(fileURLToPath(new URL(`./setup${extname(fileURLToPath(import.meta.url))}`, import.meta.url)));

type VitestNode = typeof import("vitest/node");

/** Where the wrapper config finds the plugin: it runs in this process. */
const PLUGIN_KEY = Symbol.for("ox-mutator.plugin");
/** Where it finds which of the target's projects to keep. */
const PROJECTS_KEY = Symbol.for("ox-mutator.projects");
/** Where it keeps the target's loaded config. */
const CONFIGS_KEY = Symbol.for("ox-mutator.configs");

/**
 * A config, in a temp directory outside the target, that loads the target's own config and adds
 * ox-mutator's plugin. Vitest re-loads the root config file for every `extends: true` project, so
 * the plugin reaches them on every Vitest version; plugins passed to `createVitest` only reach
 * projects when they share the root's Vite server (Vitest 5.1+). Inline projects that don't
 * extend get the plugin added directly, and those that can't hold the test files are left out.
 */
const writeWrapperConfig = (root: string, config: string | false): { file: string; directory: string } => {
  const vite = pathToFileURL(createRequire(`${root}/package.json`).resolve("vite")).href;
  const directory = mkdtempSync(join(tmpdir(), "ox-mutator-"));
  const file = join(directory, "vitest.config.mjs");
  writeFileSync(
    file,
    `import { loadConfigFromFile } from ${JSON.stringify(vite)};
const plugin = () => globalThis[Symbol.for("ox-mutator.plugin")];
// Vitest loads this again for every \`extends: true\` project. With one project left, it gets the
// root's config rather than bundling it anew; with more, each keeps its own plugin instances.
const loads = (globalThis[Symbol.for("ox-mutator.configs")] ??= new Map());
export default async (env) => {
  const key = \`\${env.command} \${env.mode}\`;
  const known = loads.get(key);
  const loaded = await (known?.shared ? known.loading : ${config === false ? "null" : `loadConfigFromFile(env, ${JSON.stringify(config)}, ${JSON.stringify(root)})`});
  const config = loaded?.config ?? {};
  const projects = globalThis[Symbol.for("ox-mutator.projects")](config.test?.projects);
  if (known === undefined) loads.set(key, { loading: Promise.resolve(loaded), shared: !Array.isArray(projects) || projects.length <= 1 });
  // Vitest snapshots the setup files to inline before configureVitest. An externalized setup
  // in node_modules would register hooks only for the first file in each shared worker.
  const withPlugin = (project) => ({
    ...project,
    plugins: [...(project.plugins ?? []), plugin()],
    test: { ...project.test, setupFiles: [${JSON.stringify(SETUP_FILE)}, ...[project.test?.setupFiles ?? []].flat()] },
  });
  const result = withPlugin(config);
  if (Array.isArray(projects)) {
    result.test.projects = projects.map((project) =>
      project !== null && typeof project === "object" && !project.extends ? withPlugin(project) : project);
  }
  return result;
};
`,
  );
  return { file, directory };
};

/** The target's own Vitest, so its config, plugins and workers match; ox-mutator's as a fallback. */
const loadVitest = async (root: string): Promise<VitestNode> => {
  try {
    const entry = createRequire(`${root}/package.json`).resolve("vitest/node");
    return (await import(pathToFileURL(entry).href)) as VitestNode;
  } catch {
    return await import("vitest/node");
  }
};

/** A planned run of one test file for one mutant. */
interface PlannedCopy extends Copy {
  readonly base: TestSpecification;
  readonly testNames: ReadonlyArray<string> | undefined;
  readonly weight: number;
}

interface CopyOutcome {
  readonly state: "killed" | "timeout" | "survived" | "empty";
  readonly killedBy?: string | undefined;
}

const pairs = (flat: ReadonlyArray<number>): Array<[number, number]> => {
  const out: Array<[number, number]> = [];
  for (let index = 0; index + 1 < flat.length; index += 2) out.push([flat[index] ?? 0, flat[index + 1] ?? 0]);
  return out;
};

const expand = (flat: ReadonlyArray<number>, into: Set<number>): void => {
  for (const [lo, hi] of pairs(flat)) for (let id = lo; id <= hi; id++) into.add(id);
};

const isTimeout = (message: string): boolean => message.includes(TIMEOUT_MESSAGE) || /timed out in \d+ms/u.test(message);

const raise = (message: string): never => {
  throw new Error(message);
};

/** What one finished copy says about its mutant. */
const outcomeOf = (module: TestModule): CopyOutcome => {
  const moduleErrors = module.errors();
  if (moduleErrors.length > 0) {
    const message = moduleErrors.map((error) => error.message).join("\n");
    return { state: isTimeout(message) ? "timeout" : "killed", killedBy: `(module) ${moduleErrors[0]?.message ?? ""}`.trim() };
  }
  let ran = 0;
  for (const test of module.children.allTests()) {
    const result = test.result();
    if (result.state === "failed") {
      const message = result.errors?.map((error) => error.message).join("\n") ?? "";
      return { state: isTimeout(message) ? "timeout" : "killed", killedBy: test.fullName };
    }
    if (result.state === "passed") ran++;
  }
  return { state: ran > 0 ? "survived" : "empty" };
};

/** Why a worker died, from Vitest's error or its causes, if one did. Vitest 4 doesn't tell the signal. */
const deathOf = (error: unknown): string | undefined => {
  for (let cause = error; cause !== undefined && cause !== null; cause = (cause as { cause?: unknown }).cause) {
    const match = /Worker exited unexpectedly(?: with (.*?) during)?/u.exec((cause as { message?: string }).message ?? "");
    if (match === null) continue;
    const how = match[1] === undefined ? "a worker died" : `a worker died with ${match[1]}`;
    return `${how}${/SIGKILL|SIGABRT|code 134/u.test(match[1] ?? "SIGKILL") ? ", most likely out of memory (try fewer workers with --concurrency)" : ""}`;
  }
  return undefined;
};

/** Waits for `promise`, at most `ms`; the timer never keeps the process alive. */
const atMost = async (promise: Promise<unknown>, ms: number): Promise<void> => {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([promise, new Promise((resolve) => (timer = setTimeout(resolve, ms).unref()))]);
  clearTimeout(timer);
};

interface GraphNode {
  readonly id: string | null;
  readonly importers: ReadonlySet<GraphNode>;
}

/** The part of a Vite 6+ dev server ox-mutator reads: each environment's module graph. */
interface Environments {
  readonly environments?: Record<string, { readonly moduleGraph: { getModulesByFile(file: string): Set<GraphNode> | undefined } }>;
}

/** `files` and every module importing them, directly or not, by path, from every project's graph. */
const importersOf = (vitest: Vitest, files: ReadonlySet<string>): Set<string> => {
  const found = new Set<string>(files);
  const queue: GraphNode[] = [];
  for (const project of vitest.projects) {
    const environments = Object.values((project.vite as unknown as Environments).environments ?? {});
    for (const environment of environments) {
      for (const file of files) queue.push(...(environment.moduleGraph.getModulesByFile(file) ?? []));
    }
  }
  while (queue.length > 0) {
    const node = queue.pop();
    if (node === undefined) continue;
    for (const importer of node.importers) {
      const path = importer.id?.replace(/\?.*$/u, "");
      if (path === undefined || found.has(path) || !isAbsolute(path) || path.includes("/node_modules/")) continue;
      found.add(path);
      queue.push(importer);
    }
  }
  return found;
};

/** Local script modules, not tests: the ones a static copy evaluates afresh. */
const isLocalScript = (path: string): boolean => /\.[cm]?[jt]sx?$/u.test(path) && !/\.(test|spec)\.[cm]?[jt]sx?$/u.test(path);

/**
 * Matches exactly these full test names (`suite > test`), as `testNamePattern` sees them: Vitest
 * 5 joins a test's names with ` > `, Vitest 4 with a space.
 */
export const exactNames = (names: ReadonlyArray<string>): RegExp => {
  const forms = names.flatMap((name) => [name, name.replaceAll(" > ", " ")]);
  return new RegExp(`^(?:${[...new Set(forms)].map((name) => name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")).join("|")})$`, "u");
};

const copyIndexOf = (moduleId: string): number | undefined => {
  const at = moduleId.indexOf("?");
  if (at === -1) return undefined;
  const value = new URLSearchParams(moduleId.slice(at + 1)).get(COPY_PARAM);
  return value === null ? undefined : Number(value);
};

/**
 * Runs the mutants against the target's tests with one warm Vitest:
 * 1. a coverage pass runs every test once and records the points each test reaches;
 * 2. every covered mutant gets one copy per test file, running only its covering tests (all of
 *    them for static mutants, with fresh local modules), all in a single batched run.
 */
export const runMutants = async (options: RunnerOptions): Promise<RunnerResult> => {
  const started = performance.now();
  const { createVitest } = await loadVitest(options.root);
  const instrumented = new Map<string, { original: string; code: string }>();
  for (const [file, source] of options.sources) {
    const mutants = options.mutants.filter((mutant) => mutant.file === file);
    if (mutants.length > 0) instrumented.set(file, { original: source, code: instrument(source, mutants).code });
  }
  const copies: PlannedCopy[] = [];
  const freshModules = new Set<string>();
  const warnings = new Set<string>();
  const plugin = oxMutatorPlugin({
    root: options.root,
    setupFile: SETUP_FILE,
    instrumented,
    copies,
    freshModules,
    timeout: options.timeout,
    isolate: options.isolate,
    onWarning: (message) => {
      if (!warnings.has(message)) options.log(`warning: ${message}`);
      warnings.add(message);
    },
  });

  let concurrency = options.concurrency;
  let progress = performance.now();
  /** The test files a worker has, by project and id, with when each last reported something. */
  const inFlight = new Map<string, { readonly moduleId: string; readonly at: number }>();
  const keyOf = (module: TestModule): string => `${module.project.name} ${module.moduleId}`;
  /** The longest a test file went without reporting anything, importing its modules included. */
  let quiet = 0;
  let finished: TestModule[] = [];
  const report = (module: TestModule): void => {
    progress = performance.now();
    quiet = Math.max(quiet, progress - (inFlight.get(keyOf(module))?.at ?? progress));
    inFlight.set(keyOf(module), { moduleId: module.moduleId, at: progress });
  };
  const reporter = {
    // Before the file is imported, which may be what hangs.
    onTestModuleQueued: report,
    onTestModuleCollected: report,
    onTestModuleStart: report,
    onTestCaseResult: (test: TestCase) => report(test.module),
    onTestModuleEnd(module: TestModule) {
      report(module);
      inFlight.delete(keyOf(module));
      finished.push(module);
      tell();
    },
  };
  /** The step under way, and what was done of it before this round. */
  let step = { step: "tests without mutants", before: 0, total: 0 };
  let told = "";
  const tell = (): void => {
    const done = Math.min(step.total, step.before + finished.length);
    if (told === `${step.step} ${done}`) return;
    told = `${step.step} ${done}`;
    options.onProgress?.({ step: step.step, done, total: step.total });
  };

  (globalThis as Record<symbol, unknown>)[PLUGIN_KEY] = plugin;
  (globalThis as Record<symbol, unknown>)[PROJECTS_KEY] = projectsFor(options.root, options.testFiles);
  const wrapper = writeWrapperConfig(options.root, options.config);
  const removeWrapper = () => rmSync(wrapper.directory, { recursive: true, force: true });
  process.on("exit", removeWrapper);
  const create = (workers = concurrency): Promise<Vitest> => {
    // A restart loads the config again: the closed Vitest's plugin instances may hold on to it.
    delete (globalThis as Record<symbol, unknown>)[CONFIGS_KEY];
    return createVitest(
      "test",
      {
        root: options.root,
        config: wrapper.file,
        // The wrapper is plain ESM: Node imports it, Vite bundles the target's config as usual.
        configLoader: "native",
        watch: false,
        reporters: [reporter],
        silent: true,
        passWithNoTests: true,
        coverage: { enabled: false },
        // Leave the target untouched: instrumented code differs between runs, so cache nothing
        // on disk and keep no results cache.
        fsModuleCache: false,
        cache: false,
        // A killed mutant is a failure: stopping at it would skip the tests of the others.
        bail: 0,
        maxWorkers: workers,
      },
      {},
    );
  };

  const previousCwd = process.cwd();
  process.chdir(options.root);
  let vitest = await create();
  try {
    // Baseline specs: each test file in every project that includes it.
    const baseSpecs: TestSpecification[] = [];
    const globbed = await vitest.globTestSpecifications([...options.testFiles]);
    for (const file of options.testFiles) {
      const specs = globbed.filter((spec) => spec.moduleId === file);
      if (specs.length === 0) throw new ConfigError(`${file} is not a test file of any Vitest project`);
      for (const spec of specs) {
        if (spec.project.config.browser.enabled) throw new ConfigError(`${spec.project.name}: browser mode is not supported`);
        if (!baseSpecs.some((known) => known.moduleId === spec.moduleId && known.project === spec.project)) baseSpecs.push(spec);
      }
    }
    const startup = performance.now() - started;

    // 1. Coverage pass.
    const coverageStarted = performance.now();
    step = { ...step, total: baseSpecs.length };
    tell();
    const baseline = await vitest.runTestSpecifications(baseSpecs);
    const failing: string[] = [];
    if (baseline.unhandledErrors.length > 0) {
      failing.push(...baseline.unhandledErrors.map((error) => `unhandled error: ${deathOf(error) ?? (error as { message?: string }).message ?? String(error)}`));
    }
    /** Per base spec: its tests' coverage, and the points reached outside any test. */
    const coverage = new Map<TestSpecification, { tests: Map<string, Set<number>>; hooks: Set<number>; weight: Map<string, number> }>();
    const staticIds = new Set<number>();
    let testCount = 0;
    const missing = new Set<string>();
    for (const spec of baseSpecs) {
      const module = baseline.testModules.find((candidate) => candidate.moduleId === spec.moduleId && candidate.project === spec.project);
      if (module === undefined) {
        failing.push(`${spec.moduleId}: did not run`);
        continue;
      }
      for (const error of module.errors()) failing.push(`${module.moduleId}: ${error.message}`);
      const tests = new Map<string, Set<number>>();
      const hooks = new Set<number>();
      const weight = new Map<string, number>();
      const file = (module.meta() as Record<string, unknown>)[META_KEY] as FileCoverageMeta | undefined;
      if (file !== undefined) {
        expand(file.s, staticIds);
        expand(file.h, hooks);
      }
      for (const test of module.children.allTests() as Iterable<TestCase>) {
        const result = test.result();
        if (result.state === "failed") failing.push(`${test.fullName}: ${result.errors?.[0]?.message ?? "failed"}`);
        const meta = (test.meta() as Record<string, unknown>)[META_KEY] as CoverageMeta | undefined;
        if (spec.pool !== "typescript" && result.state === "passed" && (meta === undefined || file === undefined)) missing.add(module.moduleId);
        if (meta === undefined) continue;
        testCount++;
        const ids = tests.get(meta.name) ?? new Set<number>();
        expand(meta.t, ids);
        tests.set(meta.name, ids);
        weight.set(meta.name, test.diagnostic()?.duration ?? 1);
      }
      coverage.set(spec, { tests, hooks, weight });
    }
    if (failing.length === 0 && missing.size > 0) {
      throw new ConfigError(`missing coverage for passing tests in ${[...missing].join(", ")} (Vitest ${vitest.version})`);
    }
    if (failing.length > 0) {
      throw new BaselineError(`the tests fail without mutants:\n  ${failing.slice(0, 10).join("\n  ")}`);
    }
    const coverageTime = performance.now() - coverageStarted;
    /** No test anywhere finished for this long: a worker is stuck outside instrumented code. */
    const stall = Math.max(options.timeout, quiet * 2) + 2_000;

    // Static copies re-evaluate the mutated files and every local module importing them.
    const staticFiles = new Set(options.mutants.filter((mutant) => staticIds.has(mutant.id)).map((mutant) => mutant.file));
    for (const file of importersOf(vitest, staticFiles)) if (isLocalScript(file)) freshModules.add(file);
    // A static mutant only runs with the test files that load its file, or whose setup does.
    const loaders = new Map<string, Set<string>>();
    const loads = (spec: TestSpecification, file: string): boolean => {
      let importers = loaders.get(file);
      if (importers === undefined) loaders.set(file, (importers = importersOf(vitest, new Set([file]))));
      // A file the graph doesn't know may load any way: every test file may need it.
      if (importers.size === 1) return true;
      return importers.has(spec.moduleId) || spec.project.config.setupFiles.some((setup) => importers.has(setup));
    };

    // 2. Plan one copy per (mutant, test file).
    const results = new Map<number, MutantResult>();
    const mutantsById = new Map(options.mutants.map((mutant) => [mutant.id, mutant]));
    for (const mutant of options.mutants) {
      const isStatic = staticIds.has(mutant.id);
      const coveredBy: string[] = [];
      const planned: PlannedCopy[] = [];
      for (const [spec, { tests, hooks, weight }] of coverage) {
        const names = [...tests].filter(([, ids]) => ids.has(mutant.id)).map(([name]) => name);
        coveredBy.push(...names);
        if (isStatic && !loads(spec, mutant.file)) continue;
        const all = isStatic || hooks.has(mutant.id);
        if (!all && names.length === 0) continue;
        const run = all ? [...tests.keys()] : names;
        const slowest = Math.max(0, ...run.map((name) => weight.get(name) ?? 0));
        planned.push({
          base: spec,
          mutantId: mutant.id,
          fresh: isStatic,
          testNames: all ? undefined : names,
          weight: run.reduce((sum, name) => sum + (weight.get(name) ?? 1), 0),
          // A test with a longer timeout of its own may take more than `options.timeout` unmutated.
          timeout: Math.max(Math.min(options.timeout, Math.max(1_000, Math.ceil(slowest * options.timeoutFactor + 500))), Math.ceil(slowest * 2)),
        });
      }
      if (isStatic && options.ignoreStatic) {
        results.set(mutant.id, { ...mutant, status: "Ignored", static: true, coveredBy });
        continue;
      }
      if (planned.length === 0) {
        results.set(mutant.id, { ...mutant, status: "NoCoverage", static: isStatic, coveredBy });
        continue;
      }
      results.set(mutant.id, { ...mutant, status: "NotRun", static: isStatic, coveredBy });
      copies.push(...planned);
    }
    /** A copy's specification in the current Vitest: one from before a restart runs nothing. */
    const specOf = (index: number): TestSpecification => {
      const { base, testNames } = copies[index] ?? raise(`unknown copy ${index}`);
      const project = vitest.projects.find((candidate) => candidate.name === base.project.name) ?? raise(`Vitest restarted without project ${base.project.name}`);
      return project.createSpecification(
        `${base.moduleId}?${COPY_PARAM}=${index}`,
        // An exact-name pattern: `testNames` only exists from Vitest 5.1.
        testNames === undefined ? undefined : { testNamePattern: exactNames(testNames) },
      );
    };

    if (process.env["OXM_DEBUG"] !== undefined) {
      options.log(`debug: ${copies.length} test file runs, ${copies.filter((copy) => copy.fresh).length} of them for static mutants`);
    }

    // 3. Run every copy in one batch; restart Vitest if a worker stops making progress.
    options.onMutating?.();
    const mutationStarted = performance.now();
    const outcomes = new Map<number, CopyOutcome[]>();
    const record = (index: number, outcome: CopyOutcome): void => {
      const copy = copies[index];
      if (copy === undefined) return;
      outcomes.set(copy.mutantId, [...(outcomes.get(copy.mutantId) ?? []), outcome]);
    };
    let pending = copies.map((_, index) => index).sort((one, other) => (copies[other]?.weight ?? 0) - (copies[one]?.weight ?? 0));
    let restart = false;
    let serial = false;
    /** The copies whose worker died while running them. */
    const crashed = new Set<number>();
    /** The copies given up on. */
    const unfinished = new Set<number>();
    /**
     * The copies in flight together when a run stalled: some may hang, and others have lost their
     * worker, which Vitest only tells once the run ends. They run last, one at a time.
     */
    const suspects = new Set<number>();
    while (pending.length > 0 || suspects.size > 0) {
      const alone = pending.length === 0;
      if (alone && !serial) options.log(`running ${suspects.size} test file runs again, one at a time`);
      if (restart || alone !== serial) {
        await atMost(vitest.close(), 2_000);
        killChildren();
        vitest = await create(alone ? 1 : concurrency);
        serial = alone;
      }
      // One worker isn't enough: Vitest replaces one that dies, and goes on to the next file.
      const batch = alone ? [...suspects].slice(0, 1) : pending;
      const done = new Set<number>();
      inFlight.clear();
      finished = [];
      step = { step: "test files with mutants", before: copies.length - pending.length - suspects.size, total: copies.length };
      tell();
      progress = performance.now();
      /** The copies that were running when the run stalled, if it did. */
      let stuck: ReadonlySet<number> | undefined;
      const inFlightCopies = (): number[] => [...inFlight.values()].map(({ moduleId }) => copyIndexOf(moduleId)).filter((index) => index !== undefined);
      const run = vitest.runTestSpecifications(batch.map(specOf));
      const result = await new Promise<Awaited<typeof run> | undefined>((resolve) => {
        const watchdog = setInterval(() => {
          if (performance.now() - progress <= stall) return;
          // A sync loop never answers a cancel: kill the workers, then give the run a moment to settle.
          clearInterval(watchdog);
          stuck = new Set(inFlightCopies());
          killChildren();
          setTimeout(() => resolve(undefined), 3_000).unref();
        }, 100);
        run.then(resolve, () => resolve(undefined)).finally(() => clearInterval(watchdog));
      });
      if (process.env["OXM_DEBUG"] !== undefined) {
        const diagnostics = (result?.testModules ?? []).map((module) => module.diagnostic());
        const sum = (key: "duration" | "environmentSetupDuration" | "prepareDuration" | "collectDuration" | "setupDuration") =>
          Math.round(diagnostics.reduce((total, diagnostic) => total + (diagnostic[key] ?? 0), 0));
        options.log(
          `debug: ${diagnostics.length} modules; duration ${sum("duration")}ms, env ${sum("environmentSetupDuration")}ms, ` +
            `prepare ${sum("prepareDuration")}ms, collect ${sum("collectDuration")}ms, setup ${sum("setupDuration")}ms`,
        );
      }
      if (stuck !== undefined && stuck.size > 1) for (const index of stuck) suspects.add(index);
      // The only copy running when the run stalled timed out.
      else for (const index of stuck ?? []) {
        done.add(index);
        record(index, { state: "timeout", killedBy: "(worker stopped responding)" });
      }
      // A run that didn't settle still told which files finished.
      for (const module of result?.testModules ?? finished) {
        const index = copyIndexOf(module.moduleId);
        if (index === undefined || done.has(index) || stuck?.has(index) === true) continue;
        if (module.state() === "pending" || module.state() === "queued") continue;
        if (stuck !== undefined && module.errors().length > 0) continue; // killed alongside: run again
        done.add(index);
        record(index, outcomeOf(module));
      }
      for (const error of result?.unhandledErrors ?? vitest.state.getUnhandledErrors()) {
        const path = (error as { VITEST_TEST_PATH?: unknown }).VITEST_TEST_PATH;
        const index = typeof path === "string" ? copyIndexOf(path) : undefined;
        if (index !== undefined) record(index, { state: "killed", killedBy: `(unhandled) ${(error as { message?: string }).message ?? ""}` });
      }
      // A worker that died takes the test files it had yet to run with it. The one it was running
      // gets a second try, then no more.
      const died = stuck === undefined ? inFlightCopies().filter((index) => !done.has(index)) : [];
      for (const index of died) (crashed.has(index) ? unfinished : crashed).add(index);
      const left = batch.filter((index) => !done.has(index) && !unfinished.has(index));
      // Nothing settled and nothing to blame: another round would go the same way.
      if (done.size === 0 && died.length === 0 && (stuck === undefined || stuck.size === 0)) for (const index of left) unfinished.add(index);
      if (alone) for (const index of [...suspects]) if (done.has(index) || unfinished.has(index)) suspects.delete(index);
      pending = alone ? [] : left.filter((index) => !unfinished.has(index) && !suspects.has(index));
      finished = [];
      step = { ...step, before: copies.length - pending.length - suspects.size };
      tell();
      restart = stuck !== undefined || left.length > 0 || died.length > 0;
      let why = "a worker stopped responding";
      if (died.length > 0) {
        why = result?.unhandledErrors.map(deathOf).find((death) => death !== undefined) ?? "a worker died";
        concurrency = Math.max(1, Math.floor(concurrency / 2));
      }
      if (pending.length > 0) options.log(`${why}; restarting Vitest with ${concurrency} worker(s) for ${pending.length} remaining test file runs`);
      else if (died.length > 0) options.log(why);
    }
    if (unfinished.size > 0) options.log(`warning: ${unfinished.size} test file runs never finished, even when tried again`);

    const notRun = new Set([...unfinished].map((index) => copies[index]?.mutantId));
    for (const [id, list] of outcomes) {
      const known = results.get(id);
      const mutant = mutantsById.get(id);
      if (known === undefined || mutant === undefined) continue;
      const killed = list.find((outcome) => outcome.state === "killed");
      const timedOut = list.find((outcome) => outcome.state === "timeout");
      const status: MutantStatus =
        killed !== undefined ? "Killed" : timedOut !== undefined ? "Timeout" : notRun.has(id) ? "NotRun" : list.every((outcome) => outcome.state === "empty") ? "Error" : "Survived";
      results.set(id, { ...known, status, killedBy: killed?.killedBy ?? timedOut?.killedBy });
    }
    return {
      mutants: options.mutants.map((mutant) => results.get(mutant.id)).filter((result) => result !== undefined),
      tests: testCount,
      timings: { startup, coverage: coverageTime, mutation: performance.now() - mutationStarted },
    };
  } finally {
    await atMost(vitest.close(), 5_000);
    killChildren();
    removeWrapper();
    process.off("exit", removeWrapper);
    delete (globalThis as Record<symbol, unknown>)[PLUGIN_KEY];
    delete (globalThis as Record<symbol, unknown>)[PROJECTS_KEY];
    delete (globalThis as Record<symbol, unknown>)[CONFIGS_KEY];
    process.chdir(previousCwd);
  }
};
