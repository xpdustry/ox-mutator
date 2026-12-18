import type { Node, Span } from "oxc-parser";

import { findOperator } from "../ast.ts";
import type { Mutation, MutationKind, Mutator, MutatorName, NodeContext } from "./types.ts";

/** `node`'s source with `[start, end)` replaced by `text`. */
export const splice = (source: string, node: Span, start: number, end: number, text: string): string =>
  source.slice(node.start, start) + text + source.slice(end, node.end);

export const mutation = (
  mutator: MutatorName,
  node: Span,
  replacement: string,
  kind: MutationKind = "expression",
): Mutation => ({ mutator, kind, start: node.start, end: node.end, replacement });

/** A binary-like node: an operator token between two operands. */
interface Operation extends Span {
  readonly operator: string;
  readonly left: Span;
  readonly right: Span;
}

/** Swaps the operator token between `left` and `right` for each of `replacements`. */
const swapOperator = (
  mutator: MutatorName,
  node: Operation,
  context: NodeContext,
  replacements: ReadonlyArray<string>,
): Mutation[] => {
  const at = findOperator(context.source, node.left.end, node.right.start, node.operator);
  if (at === -1) return [];
  return replacements.map((operator) =>
    mutation(mutator, node, splice(context.source, node, at, at + node.operator.length, operator)),
  );
};

const isStringy = (node: Node): boolean =>
  (node.type === "Literal" && typeof node.value === "string") || node.type === "TemplateLiteral";

const ARITHMETIC: Readonly<Record<string, ReadonlyArray<string>>> = {
  "+": ["-"],
  "-": ["+"],
  "*": ["/"],
  "/": ["*"],
  "%": ["*"],
};

export const arithmeticOperator: Mutator = {
  name: "ArithmeticOperator",
  nodeTypes: ["BinaryExpression"],
  mutate(node, context) {
    if (node.type !== "BinaryExpression") return [];
    const replacements = ARITHMETIC[node.operator];
    if (replacements === undefined) return [];
    // `"a" + b` concatenates: `-` only yields NaN, which every test notices.
    if (node.operator === "+" && (isStringy(node.left) || isStringy(node.right))) return [];
    return swapOperator("ArithmeticOperator", node, context, replacements);
  },
};

const EQUALITY: Readonly<Record<string, ReadonlyArray<string>>> = {
  "===": ["!=="],
  "!==": ["==="],
  "==": ["!="],
  "!=": ["=="],
  "<": ["<=", ">="],
  "<=": ["<", ">"],
  ">": [">=", "<="],
  ">=": [">", "<"],
};

export const equalityOperator: Mutator = {
  name: "EqualityOperator",
  nodeTypes: ["BinaryExpression"],
  mutate(node, context) {
    if (node.type !== "BinaryExpression") return [];
    const replacements = EQUALITY[node.operator];
    return replacements === undefined ? [] : swapOperator("EqualityOperator", node, context, replacements);
  },
};

const LOGICAL: Readonly<Record<string, ReadonlyArray<string>>> = {
  "&&": ["||"],
  "||": ["&&"],
};

export const logicalOperator: Mutator = {
  name: "LogicalOperator",
  nodeTypes: ["LogicalExpression"],
  mutate(node, context) {
    if (node.type !== "LogicalExpression") return [];
    // `a ?? b` becomes `a`: the default never applies. `a && b` would rarely type-check.
    if (node.operator === "??") return [mutation("LogicalOperator", node, context.source.slice(node.left.start, node.left.end))];
    const replacements = LOGICAL[node.operator];
    return replacements === undefined ? [] : swapOperator("LogicalOperator", node, context, replacements);
  },
};

const ASSIGNMENT: Readonly<Record<string, ReadonlyArray<string>>> = {
  "+=": ["-="],
  "-=": ["+="],
  "*=": ["/="],
  "/=": ["*="],
  "%=": ["*="],
  "&&=": ["||="],
  "||=": ["&&="],
  "??=": ["&&="],
};

export const assignmentOperator: Mutator = {
  name: "AssignmentOperator",
  nodeTypes: ["AssignmentExpression"],
  mutate(node, context) {
    if (node.type !== "AssignmentExpression") return [];
    const replacements = ASSIGNMENT[node.operator];
    if (replacements === undefined) return [];
    if (node.operator === "+=" && isStringy(node.right)) return [];
    return swapOperator("AssignmentOperator", node, context, replacements);
  },
};

export const unaryOperator: Mutator = {
  name: "UnaryOperator",
  nodeTypes: ["UnaryExpression"],
  mutate(node, context) {
    if (node.type !== "UnaryExpression") return [];
    const argument = context.source.slice(node.argument.start, node.argument.end);
    switch (node.operator) {
      case "!":
        return [mutation("UnaryOperator", node, argument)];
      case "-":
        return [mutation("UnaryOperator", node, `+${argument}`)];
      case "+":
        return [mutation("UnaryOperator", node, `-${argument}`)];
      default:
        return [];
    }
  },
};

export const updateOperator: Mutator = {
  name: "UpdateOperator",
  nodeTypes: ["UpdateExpression"],
  mutate(node, context) {
    if (node.type !== "UpdateExpression") return [];
    const argument = context.source.slice(node.argument.start, node.argument.end);
    const operator = node.operator === "++" ? "--" : "++";
    return [mutation("UpdateOperator", node, node.prefix ? `${operator}${argument}` : `${argument}${operator}`)];
  },
};
