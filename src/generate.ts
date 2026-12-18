import { parseSync } from "oxc-parser";

import { LineIndex, walk } from "./ast.ts";
import { effectBindings, type EffectApi } from "./effect.ts";
import { isLoggingCall } from "./mutators/descriptive.ts";
import { mutatorsByNodeType, type Mutation, type MutationKind, type MutatorName } from "./mutators/index.ts";

/** An inclusive, 1-based range of lines. */
export interface LineRange {
  readonly start: number;
  readonly end: number;
}

export interface Mutant {
  /** Unique within a run, from 1; `0` means no mutant is active. */
  readonly id: number;
  readonly file: string;
  readonly mutator: MutatorName;
  readonly kind: MutationKind;
  readonly start: number;
  readonly end: number;
  readonly original: string;
  readonly replacement: string;
  readonly line: number;
  readonly column: number;
  readonly endLine: number;
  readonly endColumn: number;
}

export interface GenerateOptions {
  /** Only keep mutants touching these lines; every line when omitted. */
  readonly lines?: ReadonlyArray<LineRange> | undefined;
  /** Only run these mutators; all when omitted. */
  readonly mutators?: ReadonlySet<MutatorName> | undefined;
  /** The id of the first mutant; ids count up from it. */
  readonly firstId?: number;
  /** The exports of the project's installed Effect: Effect mutators only name existing ones. */
  readonly effectApi?: EffectApi | undefined;
}

export class ParseError extends Error {
  override readonly name = "ParseError";
}

const DISABLE = /ox-mutator-disable(-next-line|-line)?(?:\s+([\w,\s]+))?/u;

/** Lines where a comment turns some (or all, when `undefined`) mutators off. */
const disabledLines = (
  comments: ReadonlyArray<{ value: string; start: number; end: number }>,
  lines: LineIndex,
): Map<number, ReadonlySet<string> | undefined> => {
  const disabled = new Map<number, ReadonlySet<string> | undefined>();
  for (const comment of comments) {
    const match = DISABLE.exec(comment.value);
    if (match === null) continue;
    const names = match[2]?.split(/[\s,]+/u).filter((name) => name !== "");
    const only = names === undefined || names.length === 0 ? undefined : new Set(names);
    const line = lines.position(comment.start).line;
    if (match[1] === "-next-line") disabled.set(line + 1, only);
    else if (match[1] === "-line") disabled.set(line, only);
    else {
      // A bare `ox-mutator-disable` turns the rest of the file off.
      disabled.set(REST_OF_FILE, only);
      disabled.set(-line, only);
    }
  }
  return disabled;
};

/** Key of the line from which a bare `ox-mutator-disable` applies, stored negated. */
const REST_OF_FILE = 0;

const isDisabled = (
  disabled: ReadonlyMap<number, ReadonlySet<string> | undefined>,
  line: number,
  mutator: string,
): boolean => {
  const matches = (key: number) => disabled.has(key) && (disabled.get(key)?.has(mutator) ?? true);
  if (matches(line)) return true;
  if (!disabled.has(REST_OF_FILE)) return false;
  for (const [key] of disabled) if (key < 0 && line >= -key && matches(key)) return true;
  return false;
};

const touches = (ranges: ReadonlyArray<LineRange>, start: number, end: number): boolean =>
  ranges.some((range) => range.start <= end && start <= range.end);

/** Parses `source` and lists its mutants, in source order. */
export const generateMutants = (file: string, source: string, options: GenerateOptions = {}): Mutant[] => {
  const parsed = parseSync(file, source, { preserveParens: false });
  const fatal = parsed.errors.filter((error) => error.severity === "Error");
  if (fatal.length > 0) {
    throw new ParseError(`${file}: ${fatal.map((error) => error.message).join("; ")}`);
  }
  const index = mutatorsByNodeType(options.mutators);
  const lines = new LineIndex(source);
  const disabled = disabledLines(parsed.comments, lines);
  const namespaces = new Set<string>();
  for (const statement of parsed.program.body) {
    if (statement.type !== "ImportDeclaration") continue;
    for (const specifier of statement.specifiers) {
      if (specifier.type === "ImportNamespaceSpecifier") namespaces.add(specifier.local.name);
    }
  }
  const effect = effectBindings(parsed.program);
  const mutations: Mutation[] = [];
  walk(parsed.program, ({ node, parent, key, ancestors }) => {
    const context = { source, parent, key, ancestors, namespaces, effect, effectApi: options.effectApi };
    // Logging and annotating calls decide nothing: leave all of them alone.
    if (isLoggingCall(node, context)) return false;
    for (const mutator of index.get(node.type) ?? []) mutations.push(...mutator.mutate(node, context));
    return true;
  });

  const seen = new Set<string>();
  const mutants: Mutant[] = [];
  let id = options.firstId ?? 1;
  mutations.sort((one, other) => one.start - other.start || other.end - one.end);
  for (const mutation of mutations) {
    const original = source.slice(mutation.start, mutation.end);
    if (mutation.replacement === original) continue;
    const identity = `${mutation.start}:${mutation.end}:${mutation.replacement}`;
    if (seen.has(identity)) continue;
    seen.add(identity);
    const from = lines.position(mutation.start);
    const to = lines.position(mutation.end);
    if (options.lines !== undefined && !touches(options.lines, from.line, to.line)) continue;
    if (isDisabled(disabled, from.line, mutation.mutator)) continue;
    mutants.push({
      id: id++,
      file,
      mutator: mutation.mutator,
      kind: mutation.kind,
      start: mutation.start,
      end: mutation.end,
      original,
      replacement: mutation.replacement,
      line: from.line,
      column: from.column,
      endLine: to.line,
      endColumn: to.column,
    });
  }
  return mutants;
};
