export { parseDiff, changedSince } from "./diff.ts";
export { generateMutants, ParseError, type GenerateOptions, type LineRange, type Mutant } from "./generate.ts";
export { instrument, ACTIVE_GLOBAL, COVER_GLOBAL, type Instrumented } from "./instrument.ts";
export { MUTATORS, MUTATOR_NAMES, type Mutation, type Mutator, type MutatorName } from "./mutators/index.ts";
export { mutate, DEFAULT_TIMEOUT, DEFAULT_TIMEOUT_FACTOR, type MutateOptions } from "./mutate.ts";
export { buildReport, formatHuman, formatJson, type Report, type ReportedMutant, type Summary } from "./report.ts";
export { BaselineError, ConfigError, runMutants, type MutantResult, type MutantStatus } from "./vitest/runner.ts";
