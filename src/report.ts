import { relative } from "pathe";
import { styleText } from "node:util";

import type { Mutant } from "./generate.ts";
import type { MutantResult, MutantStatus } from "./vitest/runner.ts";

export type ReportStatus = MutantStatus | "Pending";

export interface ReportedMutant {
  readonly id: number;
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly mutator: string;
  readonly original: string;
  readonly replacement: string;
  readonly status: ReportStatus;
  readonly static: boolean;
  readonly coveredBy: ReadonlyArray<string>;
  readonly killedBy?: string | undefined;
  readonly compileError?: string | undefined;
}

export interface Summary {
  readonly total: number;
  readonly killed: number;
  readonly survived: number;
  readonly timeout: number;
  readonly noCoverage: number;
  readonly ignored: number;
  readonly errors: number;
  /** Mutants whose tests never finished: left out of the score, which says nothing about them. */
  readonly notRun: number;
  /** Survivors the type checker rules out: left out of the score. */
  readonly compileErrors: number;
  readonly static: number;
  /** Detected (killed + timeout) over valid mutants (detected + survived + no coverage), in %. */
  readonly score: number | null;
  /** Detected over covered mutants, in %. */
  readonly coveredScore: number | null;
}

export interface Report {
  readonly tool: "ox-mutator";
  readonly schemaVersion: 1;
  readonly cwd: string;
  readonly root: string;
  readonly config: string | null;
  readonly testFiles: ReadonlyArray<string>;
  readonly tests: number;
  readonly wallTimeMs: number;
  readonly timings: {
    readonly generation: number;
    readonly startup: number;
    readonly coverage: number;
    readonly mutation: number;
    readonly typecheck: number;
  };
  readonly summary: Summary;
  readonly files: ReadonlyArray<{ readonly file: string; readonly mutants: number; readonly score: number | null }>;
  /** Survived and uncovered mutants: the test gaps. */
  readonly survivors: ReadonlyArray<ReportedMutant>;
  readonly mutants: ReadonlyArray<ReportedMutant>;
}

type Result = Mutant & Pick<MutantResult, "static" | "coveredBy" | "killedBy" | "compileError"> & { readonly status: ReportStatus };

const percent = (part: number, whole: number): number | null => (whole === 0 ? null : Math.round((part / whole) * 10_000) / 100);

const summarize = (results: ReadonlyArray<Result>): Summary => {
  const count = (status: ReportStatus) => results.filter((result) => result.status === status).length;
  const killed = count("Killed");
  const timeout = count("Timeout");
  const survived = count("Survived");
  const noCoverage = count("NoCoverage");
  const detected = killed + timeout;
  return {
    total: results.length,
    killed,
    survived,
    timeout,
    noCoverage,
    ignored: count("Ignored"),
    errors: count("Error"),
    notRun: count("NotRun"),
    compileErrors: count("CompileError"),
    static: results.filter((result) => result.static).length,
    score: percent(detected, detected + survived + noCoverage),
    coveredScore: percent(detected, detected + survived),
  };
};

export const buildReport = (input: {
  readonly cwd: string;
  readonly root: string;
  readonly config: string | undefined;
  readonly results: ReadonlyArray<Result>;
  readonly testFiles: ReadonlyArray<string>;
  readonly tests: number;
  readonly started: number;
  readonly generation: number;
  readonly timings?: { readonly startup: number; readonly coverage: number; readonly mutation: number; readonly typecheck: number } | undefined;
}): Report => {
  const at = (file: string) => relative(input.cwd, file) || file;
  const mutants = input.results.map(
    (result): ReportedMutant => ({
      id: result.id,
      file: at(result.file),
      line: result.line,
      column: result.column,
      mutator: result.mutator,
      original: result.original,
      replacement: result.replacement,
      status: result.status,
      static: result.static,
      coveredBy: result.coveredBy,
      ...(result.killedBy === undefined ? {} : { killedBy: result.killedBy }),
      ...(result.compileError === undefined ? {} : { compileError: result.compileError }),
    }),
  );
  const files = [...new Set(input.results.map((result) => result.file))].map((file) => {
    const own = input.results.filter((result) => result.file === file);
    return { file: at(file), mutants: own.length, score: summarize(own).score };
  });
  const round = (value: number) => Math.round(value);
  return {
    tool: "ox-mutator",
    schemaVersion: 1,
    cwd: input.cwd,
    root: input.root,
    config: input.config ?? null,
    testFiles: input.testFiles.map(at),
    tests: input.tests,
    wallTimeMs: round(performance.now() - input.started),
    timings: {
      generation: round(input.generation),
      startup: round(input.timings?.startup ?? 0),
      coverage: round(input.timings?.coverage ?? 0),
      mutation: round(input.timings?.mutation ?? 0),
      typecheck: round(input.timings?.typecheck ?? 0),
    },
    summary: summarize(input.results),
    files,
    survivors: mutants.filter((mutant) => mutant.status === "Survived" || mutant.status === "NoCoverage"),
    mutants,
  };
};

/** The report as JSON; `all` keeps every mutant, otherwise only the survivors are listed. */
export const formatJson = (report: Report, all: boolean): string =>
  JSON.stringify(all ? report : { ...report, mutants: undefined }, null, 2);

const oneLine = (code: string, width = 60): string => {
  const flat = code.replace(/\s+/gu, " ").trim();
  return flat.length > width ? `${flat.slice(0, width - 1)}…` : flat;
};

const STATUS_COLORS: Readonly<Record<ReportStatus, Parameters<typeof styleText>[0]>> = {
  Killed: "green",
  Timeout: "green",
  Survived: "red",
  NoCoverage: "yellow",
  Ignored: "gray",
  Error: "magenta",
  NotRun: "magenta",
  CompileError: "gray",
  Pending: "gray",
};

/** A concise summary, then the test gaps (or every mutant with `all`). */
export const formatHuman = (report: Report, all: boolean, color: boolean): string => {
  const paint = (style: Parameters<typeof styleText>[0], text: string) => (color ? styleText(style, text) : text);
  const lines: string[] = [];
  const listed = all ? report.mutants : report.mutants.filter((mutant) => mutant.status === "NotRun" || report.survivors.includes(mutant));
  for (const mutant of listed) {
    const tag = paint(STATUS_COLORS[mutant.status], mutant.status.padEnd(10));
    const where = `${mutant.file}:${mutant.line}:${mutant.column}`;
    const flags = mutant.static ? paint("cyan", " [static]") : "";
    lines.push(`${tag} ${where} ${paint("bold", mutant.mutator)}${flags}`);
    lines.push(`           ${paint("red", `- ${oneLine(mutant.original)}`)}`);
    lines.push(`           ${paint("green", `+ ${oneLine(mutant.replacement)}`)}`);
    if (mutant.compileError !== undefined) lines.push(paint("gray", `           ${oneLine(mutant.compileError, 100)}`));
    if (mutant.status === "Survived" && mutant.coveredBy.length > 0) {
      const names = mutant.coveredBy.slice(0, 3).join("; ");
      const more = mutant.coveredBy.length > 3 ? ` (+${mutant.coveredBy.length - 3})` : "";
      lines.push(paint("gray", `           covered by: ${oneLine(names, 100)}${more}`));
    }
  }
  if (listed.length > 0) lines.push("");
  const summary = report.summary;
  const score = summary.score === null ? "n/a" : `${summary.score.toFixed(2)}%`;
  for (const file of report.files) {
    lines.push(`${file.file}: ${file.mutants} mutants, ${file.score === null ? "n/a" : `${file.score.toFixed(2)}%`}`);
  }
  const parts = [
    `${summary.killed} killed`,
    `${summary.timeout} timeout`,
    `${summary.survived} survived`,
    `${summary.noCoverage} no coverage`,
    ...(summary.ignored > 0 ? [`${summary.ignored} ignored`] : []),
    ...(summary.errors > 0 ? [`${summary.errors} errors`] : []),
    ...(summary.notRun > 0 ? [`${summary.notRun} not run`] : []),
    ...(summary.compileErrors > 0 ? [`${summary.compileErrors} don't compile`] : []),
    `${summary.static} static`,
  ];
  lines.push(`${paint("bold", `Mutation score ${score}`)} (${summary.total} mutants: ${parts.join(", ")})`);
  const { timings } = report;
  lines.push(
    paint(
      "gray",
      `${report.tests} tests in ${report.testFiles.length} file(s); ${(report.wallTimeMs / 1000).toFixed(2)}s ` +
        `(generate ${timings.generation}ms, startup ${timings.startup}ms, coverage ${timings.coverage}ms, mutants ${timings.mutation}ms, ` +
        `typecheck ${timings.typecheck}ms)`,
    ),
  );
  return lines.join("\n");
};
