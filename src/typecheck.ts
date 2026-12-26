import { execFile, execFileSync } from "node:child_process";
import { copyFile, stat, symlink } from "node:fs/promises";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { promisify } from "node:util";

import { spawn } from "cross-spawn";
import { basename, delimiter, dirname, join, normalize, relative, resolve } from "pathe";

import { cloneOf, planClones, PROBE, unclone, type ClonePlan } from "./clones.ts";
import type { Mutant } from "./generate.ts";
import { killTree, WINDOWS } from "./processes.ts";
import type { Progress } from "./progress.ts";

/**
 * Type checks survivors, and only them: a survivor that doesn't compile is no test gap, since the
 * type checker already rules it out. Checks run the project's own checker on the survivor's whole
 * tsconfig project, in a mirror of the repository: sources are copied, everything git ignores
 * (every `node_modules`, generated types) is a symlink to the real thing, so resolution matches
 * the project's. A project that has errors without mutants says so, and its survivors stay unchecked.
 *
 * One run per project judges most survivors at once, through sibling clones (see `clones.ts`);
 * the survivors whose exported types change get a run of their own. A checker that finds syntax
 * errors stops before the types, so the clones that have some are left out of a second run.
 */

export interface TypecheckOptions {
  /** Where to look for the repository and the checker. */
  readonly cwd: string;
  /** The checker, such as `effect-tsgo tsrs`; found in `node_modules/.bin` when omitted. */
  readonly command?: string | undefined;
  readonly concurrency: number;
  readonly log: (message: string) => void;
  readonly onProgress?: ((progress: Progress) => void) | undefined;
}

export interface TypecheckResult {
  /** The first new error of each survivor that doesn't compile, by mutant id. */
  readonly errors: ReadonlyMap<number, string>;
  /** The checker that ran, or why none did. */
  readonly checker: string | undefined;
  /** How many survivors it checked: those in a tsconfig project whose types it can check. */
  readonly checked: number;
  /** How many times the checker ran. */
  readonly runs: number;
  readonly skipped?: string | undefined;
}

/** Checkers by preference: the native ones first. */
const CHECKERS = ["tsrs", "tsgo", "tsc"] as const;

const TYPESCRIPT = /\.[cm]?tsx?$/u;
const SOURCE = /\.(?:[cm]?[jt]sx?|json)$/u;

const git = (cwd: string, args: ReadonlyArray<string>): string =>
  execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });

/** The nearest `tsconfig.json` from `file`'s folder up to `top`. */
const tsconfigOf = (file: string, top: string): string | undefined => {
  for (let directory = dirname(file); ; directory = dirname(directory)) {
    const candidate = join(directory, "tsconfig.json");
    if (existsSync(candidate)) return candidate;
    if (directory === top || dirname(directory) === directory) return undefined;
  }
};

/**
 * The checker, as argv, from the `node_modules/.bin` of `from` or a folder above, up to `top`. A
 * native one beats a nearer `tsc`: a monorepo checks its packages with the one at its root, and a
 * package may only have its own `typescript` for a tool that needs it.
 */
export const findChecker = (from: string, top: string, command: string | undefined): string[] | undefined => {
  // Words, or "quoted words" for paths with spaces.
  const words = command === undefined ? undefined : [...command.matchAll(/"([^"]*)"|(\S+)/gu)].map((match) => match[1] ?? match[2] ?? "");
  const bins: string[] = [];
  for (let directory = from; ; directory = dirname(directory)) {
    bins.push(join(directory, "node_modules/.bin"));
    if (directory === top || dirname(directory) === directory) break;
  }
  for (const name of words === undefined ? CHECKERS : [words[0] ?? ""]) {
    const bin = bins.find((candidate) => existsSync(join(candidate, name)));
    if (bin !== undefined) return [join(bin, name), ...(words ?? []).slice(1)];
  }
  // An override that isn't a project binary runs as given, from PATH.
  return words;
};

/** An empty folder for a mirror. Real path: checkers print real paths, and /tmp may be a link. */
const mirrorRoot = (): string => normalize(realpathSync(mkdtempSync(join(tmpdir(), "ox-mutator-types-"))));

/**
 * Fills `root` with a copy of the repository's sources, with what git ignores linked to the real
 * files. Asynchronous, so it overlaps the tests starting.
 */
/** Windows only links files with Developer Mode on: folders become junctions, files copies. */
const link = async (target: string, path: string): Promise<void> => {
  if (!WINDOWS) return symlink(target, path);
  if ((await stat(target)).isDirectory()) return symlink(target, path, "junction");
  return copyFile(target, path);
};

const mirror = async (top: string, root: string): Promise<void> => {
  const listed = async (args: ReadonlyArray<string>) =>
    (await promisify(execFile)("git", ["ls-files", "-z", ...args], { cwd: top, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 })).stdout
      .split("\0")
      .filter((path) => path !== "");
  const [tracked, ignored] = await Promise.all([
    listed(["--cached", "--others", "--exclude-standard"]),
    listed(["--others", "--ignored", "--exclude-standard", "--directory"]),
  ]);
  const present = tracked.filter((path) => existsSync(join(top, path)));
  for (const directory of new Set(present.map((path) => dirname(join(root, path))))) mkdirSync(directory, { recursive: true });
  await Promise.all(present.map((path) => (SOURCE.test(path) ? copyFile(join(top, path), join(root, path)) : link(join(top, path), join(root, path)))));
  for (const path of ignored) {
    const clean = path.replace(/\/$/u, "");
    const target = join(root, clean);
    if (existsSync(target)) continue;
    mkdirSync(dirname(target), { recursive: true });
    await link(join(top, clean), target);
  }
};

const DIAGNOSTIC = /^(.+?)\((\d+),\d+\): error (TS\d+): (.*)$/u;

/**
 * Hygiene checks, not type errors: unused declarations (`noUnused*`) and unreachable code. A mutant
 * that only trips these still runs, and its behavior change is a gap the tests should catch.
 */
const HYGIENE = new Set(["TS6133", "TS6138", "TS6192", "TS6196", "TS6198", "TS6199", "TS6205", "TS7027", "TS7028"]);

interface Diagnostic {
  /** Absolute, or empty when the line names no file. */
  readonly file: string;
  readonly line: number;
  /** `file: TScode: message`, without positions, which shift with each mutant. */
  readonly text: string;
}

/** The errors in a checker's output; `cwd` is where it ran, `root` what paths are shown relative to. */
const diagnosticsOf = (output: string, cwd: string, root: string): Diagnostic[] =>
  output
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.includes("error TS"))
    .flatMap((line) => {
      const match = DIAGNOSTIC.exec(line);
      if (match === null) return [{ file: "", line: 0, text: line }];
      if (HYGIENE.has(match[3] ?? "")) return [];
      const file = resolve(cwd, match[1] ?? "");
      return [{ file, line: Number(match[2]), text: `${unclone(relative(root, file))}: ${match[3]}: ${unclone(match[4] ?? "")}` }];
    });

/** `nice` from `PATH`: a checker beside the tests should only take the CPU they leave. */
const NICE =
  WINDOWS
    ? undefined
    : (process.env["PATH"] ?? "").split(delimiter).map((directory) => join(directory, "nice")).find((path) => existsSync(path));

interface RunOptions {
  readonly signal: AbortSignal;
  /** Yield the CPU to other processes. */
  readonly nice?: boolean;
}

const run = (argv: ReadonlyArray<string>, project: string, cwd: string, extra: ReadonlyArray<string>, options: RunOptions): Promise<string> =>
  new Promise((resolveRun) => {
    const started = performance.now();
    const [command, ...args] = argv;
    const niced = options.nice === true && NICE !== undefined;
    const signal = AbortSignal.any([options.signal, AbortSignal.timeout(300_000)]);
    // Its own process group, stopped as a whole: a checker such as TypeScript 7's `tsc` is a
    // launcher whose compiler would outlive it, and write into a removed mirror.
    const group = !WINDOWS;
    // cross-spawn: on Windows, `.bin/tsc` is a `tsc.cmd` shim that only cmd.exe runs, with its
    // arguments escaped for it.
    const child = spawn(
      niced ? (NICE ?? "nice") : (command ?? "tsc"),
      [...(niced ? ["-n", "19", command ?? "tsc"] : []), ...args, "-p", project, "--noEmit", "--pretty", "false", ...extra],
      { cwd, detached: group, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
    );
    const stop = () => {
      if (child.pid === undefined) return;
      if (WINDOWS) killTree(child.pid);
      else if (group) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          // Already gone.
        }
      } else child.kill("SIGKILL");
    };
    let output = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (output += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (output += chunk));
    let failure = "";
    child.on("error", (error) => (failure = error.message));
    child.on("close", (code, killed) => {
      signal.removeEventListener("abort", stop);
      if (process.env["OXM_DEBUG"] !== undefined) {
        process.stderr.write(`ox-mutator: debug: ${command === undefined ? undefined : basename(command)} ${extra.join(" ").slice(0, 40)}${niced ? " (niced)" : ""} ${Math.round(performance.now() - started)}ms\n`);
      }
      const why = failure !== "" ? failure : code !== 0 ? `exited with ${code ?? killed}` : "";
      resolveRun(output.trim() === "" && why !== "" ? `error TS0: ${why}` : output);
    });
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
  });

/** What `errors` has that `baseline` doesn't, as multisets. */
const added = (errors: ReadonlyArray<string>, baseline: ReadonlyArray<string>): string[] => {
  const left = [...baseline];
  return errors.filter((error) => {
    const at = left.indexOf(error);
    if (at === -1) return true;
    left.splice(at, 1);
    return false;
  });
};

/** Whether writing `file` lands in `root`, not through a link into the repository. */
const inside = (root: string, file: string): boolean => {
  try {
    const real = normalize(realpathSync(dirname(file)));
    return real.startsWith(`${root}/`) || real === root;
  } catch {
    return false;
  }
};

/** What the batch run says of a candidate. */
type Verdict = { readonly error: string } | "compiles" | "alone" | "outside";

/** A type check under way: the batch runs as soon as it starts, survivors are judged later. */
export interface Typecheck {
  /** Settles `survivors`, some of the candidates it started with, then cleans up. */
  readonly judge: (survivors: ReadonlyArray<Mutant>) => Promise<TypecheckResult>;
  /** Stops the checker and cleans up, when no survivors will come. */
  readonly dispose: () => Promise<void>;
  /** The tests are about to need every core: a batch still running stops, and runs again later. */
  readonly makeRoom: () => void;
}

const skip = (skipped: string): Typecheck => ({
  judge: () => Promise.resolve({ errors: new Map(), checker: undefined, checked: 0, runs: 0, skipped }),
  dispose: () => Promise.resolve(),
  makeRoom: () => undefined,
});

/**
 * Starts checking `candidates`, the mutants that may survive, before their tests tell which do:
 * the batch run overlaps the tests' startup and coverage. Only `judge`'s survivors get verdicts,
 * and only they get runs of their own, so a killed mutant stays killed whatever the checker says.
 */
export const startTypecheck = (candidates: ReadonlyArray<Mutant>, options: TypecheckOptions): Typecheck => {
  if (candidates.length === 0) return skip("no survivors");
  let top: string;
  try {
    top = git(options.cwd, ["rev-parse", "--show-toplevel"]).trim();
  } catch {
    return skip("not a git repository");
  }
  const projects = new Map(candidates.map((mutant) => [mutant.id, tsconfigOf(mutant.file, top)]));
  const checkers = new Map<string, string[]>();
  for (const project of projects.values()) {
    if (project === undefined || checkers.has(project)) continue;
    const checker = findChecker(dirname(project), top, options.command);
    if (checker !== undefined) checkers.set(project, checker);
  }
  if ([...projects.values()].every((project) => project === undefined)) return skip("no tsconfig.json");
  if (checkers.size === 0) return skip("no tsrs, tsgo or tsc in node_modules/.bin");
  const labelOf = (project: string): string => (checkers.get(project) ?? []).map((word, index) => (index === 0 ? basename(word) : word)).join(" ");
  const label = [...new Set([...checkers.keys()].map(labelOf))].join(", ");
  const debug = (message: string) => {
    if (process.env["OXM_DEBUG"] !== undefined) options.log(`debug: ${message}`);
  };

  const abort = new AbortController();
  const mirrors = [mirrorRoot()];
  // Even when the process exits mid-run: stop the checker, leave no mirror behind.
  const onExit = () => {
    abort.abort();
    for (const mirrored of mirrors) rmSync(mirrored, { recursive: true, force: true });
  };
  process.on("exit", onExit);
  const root = mirrors[0] ?? "";
  const inMirror = (mirrored: string, path: string) => join(mirrored, relative(top, path));
  // Incremental: once warm, a check only redoes the mutated file and what depends on it.
  const buildInfo = (mirrored: string, project: string) =>
    join(mirrored, `.ox-mutator-${relative(top, project).replace(/[^\w]+/gu, "-")}.tsbuildinfo`);
  // Relative to where the checker runs, so the option reads the same in every mirror and the
  // build info copied from the first stays valid in the others.
  const incremental = (mirrored: string, project: string) => [
    "--incremental",
    "--tsBuildInfoFile",
    relative(dirname(inMirror(mirrored, project)), buildInfo(mirrored, project)),
  ];
  let runs = 0;
  const check = async (mirrored: string, project: string, extra: ReadonlyArray<string>, signal = abort.signal, nice = false): Promise<string> => {
    if (signal.aborted) throw new Error("type check stopped");
    const output = await run(checkers.get(project) ?? [], inMirror(mirrored, project), dirname(inMirror(mirrored, project)), extra, { signal, nice });
    if (signal.aborted) throw new Error("type check stopped");
    runs++;
    return output;
  };

  const verdictOf = (
    mutant: Mutant,
    plan: ClonePlan | undefined,
    listed: ReadonlySet<string>,
    inClone: (path: string) => string[],
    diagnostics: ReadonlyArray<Diagnostic>,
  ): Verdict => {
    const original = inMirror(root, mutant.file);
    // A tsconfig that doesn't hold the file, such as a root one excluding it, can't judge it.
    if (!listed.has(original) || !inside(root, original)) return "outside";
    const clone = cloneOf(original, mutant.id);
    if (plan === undefined || !listed.has(clone)) return "alone";
    const fresh = added(inClone(clone), inClone(cloneOf(original, 0)));
    if (fresh.length > 0) return { error: fresh[0] ?? "" };
    // It compiles by itself; importers only see a difference if its exports' types changed.
    const exports = plan.check;
    if (exports === undefined) return "compiles";
    const failed = diagnostics.filter((diagnostic) => diagnostic.file === exports.path).map((diagnostic) => exports.lines.get(diagnostic.line));
    return !listed.has(exports.path) || failed.includes(undefined) || failed.includes(0) || failed.includes(mutant.id) ? "alone" : "compiles";
  };
  const errorsIn = async (mirrored: string, project: string, signal = abort.signal, nice = false): Promise<string[]> =>
    diagnosticsOf(await check(mirrored, project, incremental(mirrored, project), signal, nice), dirname(inMirror(mirrored, project)), mirrored).map((diagnostic) => diagnostic.text);
  /** The projects with errors of their own, whose survivors can't be judged. */
  const broken = new Set<string>();
  const breaks = (project: string, own: ReadonlyArray<string>): boolean => {
    if (own.length === 0) return false;
    if (!broken.has(project)) {
      options.log(`warning: ${relative(top, project)} doesn't type check without mutants (${own.length} errors from ${labelOf(project)}, such as ${own[0]}); its survivors are not type checked`);
    }
    broken.add(project);
    return true;
  };
  const filled = mirror(top, root);
  filled.catch(() => undefined);
  // 1. One run per project checks it with clones of every mutant next to their originals. It also
  // tells the files the project holds.
  const batchOf = async (mutants: ReadonlyArray<Mutant>, signal: AbortSignal, nice: boolean): Promise<Map<number, Verdict>> => {
    await filled;
    const verdicts = new Map<number, Verdict>();
    for (const project of checkers.keys()) {
      if (broken.has(project)) continue;
      let mine = mutants.filter((mutant) => projects.get(mutant.id) === project);
      // Each round leaves out at least one mutant, or is the last.
      while (mine.length > 0) {
        const plans = new Map<string, ClonePlan>();
        const written: string[] = [];
        const probes = new Set<string>();
        let output: string;
        try {
          for (const file of new Set(mine.map((mutant) => mutant.file))) {
            const mirrored = inMirror(root, file);
            if (!inside(root, mirrored)) continue;
            if (TYPESCRIPT.test(mirrored)) {
              const probe = cloneOf(mirrored, "probe");
              probes.add(probe);
              written.push(probe);
              writeFileSync(probe, PROBE);
            }
            const plan = planClones(mirrored, readFileSync(file, "utf8"), mine.filter((mutant) => mutant.file === file));
            if (typeof plan === "string") {
              debug(`${relative(top, file)} is checked one survivor at a time: ${plan}`);
              continue;
            }
            plans.set(file, plan);
            const files = [...plan.clones, ...(plan.check === undefined ? [] : [[plan.check.path, plan.check.source] as const])];
            for (const [path, source] of files) {
              written.push(path);
              writeFileSync(path, source);
            }
          }
          output = await check(root, project, ["--listFiles", ...incremental(root, project)], signal, nice);
        } finally {
          for (const path of written) rmSync(path, { force: true });
        }
        const listed = new Set(output.split("\n").map((line) => normalize(line.trim())).filter((line) => line.startsWith(root)));
        if (listed.size === 0) options.log(`${labelOf(project)} listed no files for ${relative(top, project)}: ${output.trim().split("\n")[0] ?? "no output"}`);
        const cloned = new Set(written);
        const diagnostics = diagnosticsOf(output, dirname(inMirror(root, project)), root);
        const inClone = (path: string) => diagnostics.filter((diagnostic) => diagnostic.file === path).map((diagnostic) => diagnostic.text);
        const judged = new Map(mine.map((mutant) => [mutant.id, verdictOf(mutant, plans.get(mutant.file), listed, inClone, diagnostics)]));
        for (const [id, verdict] of judged) verdicts.set(id, verdict);
        const own = diagnostics.filter((diagnostic) => !cloned.has(diagnostic.file)).map((diagnostic) => diagnostic.text);
        // Errors outside the clones are the project's own, unless a clone causes them: a run without any tells.
        if (own.length > 0 && breaks(project, await errorsIn(root, project, signal, nice))) break;
        // A project that lists its `files` has no probe, and then a missing error says nothing.
        if ([...probes].some((probe) => listed.has(probe)) && !diagnostics.some((diagnostic) => probes.has(diagnostic.file))) {
          // Only the syntax errors are known: the other verdicts wait for the types. A file outside
          // the project is settled, but its clones may be inside, and may be what doesn't parse.
          const left = mine.filter((mutant) => judged.get(mutant.id) === "compiles" || judged.get(mutant.id) === "alone");
          if (left.length < mine.length) {
            debug(`${labelOf(project)} checked no types in ${relative(top, project)}; running again on ${left.length} of ${mine.length} mutants`);
            mine = left;
            continue;
          }
          // Nothing to leave out: errors in our own files don't show in a mutant's own run. No
          // errors at all is `noCheck`.
          if (diagnostics.length > 0) for (const mutant of mine) verdicts.set(mutant.id, "alone");
        }
        break;
      }
    }
    return verdicts;
  };
  /** The batch under way: first on every candidate, beside the tests' startup and coverage. */
  const start = (mutants: ReadonlyArray<Mutant>, nice: boolean) => {
    debug(`type checking ${mutants.length} mutants in one run${nice ? ", beside the tests" : ""}`);
    const stop = new AbortController();
    const batch = { stop, done: false, verdicts: batchOf(mutants, AbortSignal.any([abort.signal, stop.signal]), nice) };
    // Judged or disposed, it's awaited; until then a failure must not go unhandled.
    batch.verdicts.then(
      () => (batch.done = true),
      () => (batch.done = true),
    );
    return batch;
  };
  // Niced, it only takes the CPU the tests leave.
  let batch = start(candidates, true);

  let disposed: Promise<void> | undefined;
  const dispose = (): Promise<void> =>
    (disposed ??= (async () => {
      abort.abort();
      await batch.verdicts.catch(() => undefined);
      onExit();
      process.off("exit", onExit);
    })());

  const isBroken = (mutant: Mutant): boolean => broken.has(projects.get(mutant.id) ?? "");
  const judge = async (survivors: ReadonlyArray<Mutant>): Promise<TypecheckResult> => {
    const errors = new Map<number, string>();
    try {
      if (survivors.length === 0) return { errors, checker: label, checked: 0, runs, skipped: "no survivors" };
      let settled = 0;
      const settle = (count: number) => options.onProgress?.({ step: "survivors type checked", done: (settled += count), total: survivors.length });
      settle(0);
      // Stopped for the tests, it runs again on what's left: the survivors, a smaller batch.
      const verdicts = (await batch.verdicts.catch(() => undefined)) ?? (await (batch = start(survivors, false)).verdicts);
      /** Survivors only a run of their own can judge: their exports changed, or they can't be cloned. */
      const alone: Mutant[] = [];
      let outside = 0;
      for (const mutant of survivors) {
        if (isBroken(mutant)) continue;
        const verdict = verdicts.get(mutant.id) ?? "outside";
        if (verdict === "outside") outside++;
        else if (verdict === "alone") alone.push(mutant);
        else if (verdict !== "compiles") errors.set(mutant.id, verdict.error);
      }
      if (outside > 0) options.log(`${outside} survivors are in no tsconfig project; not type checked`);
      debug(`${survivors.filter((mutant) => !isBroken(mutant)).length - outside - alone.length} survivors judged in one run, ${alone.length} need their own`);

      settle(survivors.length - alone.length);
      // 2. A run per remaining survivor, on the whole project, warm from the first.
      // Each mirror pays a cold first check (an incremental build computes signatures on its first
      // change), so a second one helps, more mostly repeat that work.
      const slots = Math.max(1, Math.min(options.concurrency, 2, alone.length));
      while (mirrors.length < slots) {
        const other = mirrorRoot();
        mirrors.push(other);
        await mirror(top, other);
        for (const project of new Set(alone.map((mutant) => projects.get(mutant.id) ?? ""))) {
          if (existsSync(buildInfo(root, project))) copyFileSync(buildInfo(root, project), buildInfo(other, project));
        }
      }
      // The errors each project has unmutated, once a survivor has some. The batch doesn't tell:
      // checkers only look for declaration errors when there are no others, and clones have some.
      const baselines = new Map<string, Promise<string[]>>();
      const baselineOf = (mirrored: string, project: string): Promise<string[]> => {
        const baseline = baselines.get(project) ?? errorsIn(mirrored, project);
        baselines.set(project, baseline);
        return baseline;
      };
      const work = async (mirrored: string): Promise<void> => {
        for (let mutant = alone.shift(); mutant !== undefined; mutant = alone.shift(), settle(1)) {
          if (isBroken(mutant)) continue;
          const project = projects.get(mutant.id) ?? "";
          const file = inMirror(mirrored, mutant.file);
          const original = readFileSync(mutant.file, "utf8");
          // A fresh file, never a write through a link.
          rmSync(file, { force: true });
          writeFileSync(file, original.slice(0, mutant.start) + mutant.replacement + original.slice(mutant.end));
          let found: string[];
          try {
            found = await errorsIn(mirrored, project);
          } finally {
            rmSync(file, { force: true });
            writeFileSync(file, original);
          }
          if (found.length === 0) continue;
          if (!breaks(project, await baselineOf(mirrored, project))) errors.set(mutant.id, found[0] ?? "");
        }
      };
      await Promise.all(mirrors.slice(0, slots).map(work));
      // Found broken only now, a project's earlier verdicts go too.
      for (const mutant of survivors) if (isBroken(mutant)) errors.delete(mutant.id);
      return { errors, checker: label, checked: survivors.filter((mutant) => !isBroken(mutant)).length - outside, runs };
    } finally {
      await dispose();
    }
  };
  // Mutating, the tests take every core, and a checker beside them slows them down even niced:
  // one that's not done by then stops, and runs again on the survivors alone after them.
  const makeRoom = () => {
    if (!batch.done) batch.stop.abort();
  };
  return { judge, dispose, makeRoom };
};

/** Type checks `survivors` from start to end. */
export const typecheckSurvivors = (survivors: ReadonlyArray<Mutant>, options: TypecheckOptions): Promise<TypecheckResult> =>
  startTypecheck(survivors, options).judge(survivors);
