import type { Node } from "oxc-parser";

import { methodExpression, optionalChaining } from "./calls.ts";
import { blockStatement, booleanLiteral, conditionalExpression } from "./control.ts";
import { effectCombinator, effectFailure, effectGuard, effectPredicate, effectStep } from "./effect.ts";
import { arrayDeclaration, regex, stringLiteral } from "./literals.ts";
import {
  arithmeticOperator,
  assignmentOperator,
  equalityOperator,
  logicalOperator,
  unaryOperator,
  updateOperator,
} from "./operators.ts";
import type { Mutator, MutatorName } from "./types.ts";

export * from "./types.ts";

/** Every built-in mutator. Add one here to make it available. */
export const MUTATORS: ReadonlyArray<Mutator> = [
  arithmeticOperator,
  assignmentOperator,
  equalityOperator,
  logicalOperator,
  booleanLiteral,
  conditionalExpression,
  unaryOperator,
  updateOperator,
  blockStatement,
  stringLiteral,
  arrayDeclaration,
  methodExpression,
  optionalChaining,
  regex,
  effectFailure,
  effectStep,
  effectGuard,
  effectCombinator,
  effectPredicate,
];

/** The enabled mutators, indexed by the node types they look at. */
export const mutatorsByNodeType = (
  enabled: ReadonlySet<MutatorName> | undefined,
): ReadonlyMap<Node["type"], ReadonlyArray<Mutator>> => {
  const index = new Map<Node["type"], Mutator[]>();
  for (const mutator of MUTATORS) {
    if (enabled !== undefined && !enabled.has(mutator.name)) continue;
    for (const type of mutator.nodeTypes) {
      const list = index.get(type) ?? [];
      list.push(mutator);
      index.set(type, list);
    }
  }
  return index;
};
