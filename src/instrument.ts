import type { Mutant } from "./generate.ts";
import type { MutationKind } from "./mutators/index.ts";

/**
 * Mutant switching by byte-offset edits: every mutation point of a file is compiled into one
 * module, and `globalThis.__OXM_ACTIVE__` picks the mutant at run time.
 *
 * An expression point becomes `(__oxmS(lo, hi) ? (replacement) : (original))`; a block point becomes
 * `{if (__oxmS(lo, hi)) {} else { … }}`. `__oxmS` reports the point to `globalThis.__OXM_COVER__`,
 * if set, and says whether the active mutant is one of the point's. Points nest: the original
 * branch of a point holds its inner points, each replacement is plain mutated source.
 */

export const ACTIVE_GLOBAL = "__OXM_ACTIVE__";
export const COVER_GLOBAL = "__OXM_COVER__";
/** Counts modules being evaluated: a point reached during evaluation is static. */
export const LOADING_GLOBAL = "__OXM_LOADING__";

const PRELUDE =
  `function __oxmS(lo, hi) { const g = globalThis; const cover = g.${COVER_GLOBAL}; if (cover !== undefined) cover(lo, hi); const active = g.${ACTIVE_GLOBAL}; return active >= lo && active <= hi; }` +
  `function __oxmA() { return globalThis.${ACTIVE_GLOBAL}; }` +
  `globalThis.${LOADING_GLOBAL} = (globalThis.${LOADING_GLOBAL} ?? 0) + 1;`;
const EPILOGUE = `\n;globalThis.${LOADING_GLOBAL}--;\n`;

/** A span holding one or more mutants, all of one kind. */
interface Point {
  readonly start: number;
  readonly end: number;
  readonly kind: MutationKind;
  readonly mutants: Mutant[];
  readonly children: Point[];
}

export interface Instrumented {
  readonly code: string;
  /** Mutants left out because their span crossed another's; never expected from the generator. */
  readonly skipped: ReadonlyArray<Mutant>;
}

/** Leading directives (`"use strict";`) must stay first. */
const DIRECTIVES = /^(?:#![^\n]*\n)?(?:\s*(["'])use [^"'\n]*\1;?)*/u;

const buildPoints = (mutants: ReadonlyArray<Mutant>): { roots: Point[]; skipped: Mutant[] } => {
  const byspan = new Map<string, Point>();
  for (const mutant of mutants) {
    const key = `${mutant.start}:${mutant.end}:${mutant.kind}`;
    const point = byspan.get(key) ?? { start: mutant.start, end: mutant.end, kind: mutant.kind, mutants: [], children: [] };
    point.mutants.push(mutant);
    byspan.set(key, point);
  }
  const points = [...byspan.values()].sort(
    (one, other) => one.start - other.start || other.end - one.end || (one.kind === "block" ? -1 : 1),
  );
  const roots: Point[] = [];
  const stack: Point[] = [];
  const skipped: Mutant[] = [];
  for (const point of points) {
    while (stack.length > 0 && (stack.at(-1)?.end ?? 0) <= point.start) stack.pop();
    const parent = stack.at(-1);
    if (parent !== undefined && point.end > parent.end) {
      skipped.push(...point.mutants);
      continue;
    }
    (parent?.children ?? roots).push(point);
    stack.push(point);
  }
  return { roots, skipped };
};

const renderSpan = (source: string, start: number, end: number, children: ReadonlyArray<Point>): string => {
  let out = "";
  let at = start;
  for (const child of children) {
    out += source.slice(at, child.start) + renderPoint(source, child);
    at = child.end;
  }
  return out + source.slice(at, end);
};

const renderPoint = (source: string, point: Point): string => {
  const original = renderSpan(source, point.start, point.end, point.children);
  const ids = point.mutants.map((mutant) => mutant.id);
  const lo = Math.min(...ids);
  const hi = Math.max(...ids);
  // Ids of one point are contiguous unless a line filter dropped some: list them then.
  const contiguous = hi - lo + 1 === ids.length;
  const test = contiguous ? `__oxmS(${lo}, ${hi})` : ids.map((id) => `__oxmS(${id}, ${id})`).join(" || ");
  const last = point.mutants.length - 1;
  if (point.kind === "expression") {
    const choice = point.mutants
      .map((mutant, index) => (index === last ? `(${mutant.replacement})` : `__oxmA() === ${mutant.id} ? (${mutant.replacement}) : `))
      .join("");
    return `(${test} ? (${choice}) : (${original}))`;
  }
  const choice = point.mutants
    .map((mutant, index) => (index === last ? mutant.replacement : `if (__oxmA() === ${mutant.id}) ${mutant.replacement} else `))
    .join("");
  return `{if (${test}) ${choice} else ${original}}`;
};

/** Compiles every mutant of one file's `source` into a single switchable module. */
export const instrument = (source: string, mutants: ReadonlyArray<Mutant>): Instrumented => {
  const { roots, skipped } = buildPoints(mutants);
  const body = renderSpan(source, 0, source.length, roots);
  const head = DIRECTIVES.exec(body)?.[0] ?? "";
  return { code: head + PRELUDE + body.slice(head.length) + EPILOGUE, skipped };
};
