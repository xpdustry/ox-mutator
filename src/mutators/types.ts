import type { Node } from "oxc-parser";

import type { EffectApi, EffectBindings } from "../effect.ts";

/**
 * How a mutation point is switched in the instrumented module.
 * - `expression`: the span is an expression, switched with a ternary.
 * - `block`: the span is a block statement `{ … }`, switched with `if/else`.
 */
export type MutationKind = "expression" | "block";

/** One code change a mutator proposes, as a replacement of the source span `[start, end)`. */
export interface Mutation {
  readonly mutator: MutatorName;
  readonly kind: MutationKind;
  readonly start: number;
  readonly end: number;
  readonly replacement: string;
}

/** Where a node sits in the tree: its ancestors (closest last) and the key it hangs from. */
export interface NodeContext {
  readonly source: string;
  readonly parent: Node | undefined;
  readonly key: string | undefined;
  readonly ancestors: ReadonlyArray<Node>;
  /** Names bound by `import * as Name`: `Name.sort(xs)` is a function, not a method of `Name`. */
  readonly namespaces: ReadonlySet<string>;
  /** The file's Effect imports, by local name. */
  readonly effect: EffectBindings;
  /** The exports of the project's installed Effect, when known. */
  readonly effectApi: EffectApi | undefined;
}

export interface Mutator {
  readonly name: MutatorName;
  /** The `type`s of the nodes this mutator looks at; it is never called for others. */
  readonly nodeTypes: ReadonlyArray<Node["type"]>;
  mutate(node: Node, context: NodeContext): ReadonlyArray<Mutation>;
}

export const MUTATOR_NAMES = [
  "ArithmeticOperator",
  "AssignmentOperator",
  "EqualityOperator",
  "LogicalOperator",
  "BooleanLiteral",
  "ConditionalExpression",
  "UnaryOperator",
  "UpdateOperator",
  "BlockStatement",
  "StringLiteral",
  "ArrayDeclaration",
  "MethodExpression",
  "OptionalChaining",
  "Regex",
  "EffectFailure",
  "EffectStep",
  "EffectGuard",
  "EffectCombinator",
  "EffectPredicate",
] as const;

/** The mutators `--no-effect` turns off. */
export const EFFECT_MUTATORS = ["EffectFailure", "EffectStep", "EffectGuard", "EffectCombinator", "EffectPredicate"] as const;

export type MutatorName = (typeof MUTATOR_NAMES)[number];

export const isMutatorName = (name: string): name is MutatorName =>
  (MUTATOR_NAMES as ReadonlyArray<string>).includes(name);
