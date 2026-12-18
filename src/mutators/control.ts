import type { Node } from "oxc-parser";

import { mutation } from "./operators.ts";
import type { Mutation, Mutator } from "./types.ts";

const isBooleanLiteral = (node: Node | null): boolean => node?.type === "Literal" && typeof node.value === "boolean";

export const booleanLiteral: Mutator = {
  name: "BooleanLiteral",
  nodeTypes: ["Literal"],
  mutate(node) {
    if (node.type !== "Literal" || typeof node.value !== "boolean") return [];
    return [mutation("BooleanLiteral", node, node.value ? "false" : "true")];
  },
};

/** Forces each branch condition: `if`s and ternaries both ways, loops to never run. */
export const conditionalExpression: Mutator = {
  name: "ConditionalExpression",
  nodeTypes: ["IfStatement", "ConditionalExpression", "WhileStatement", "DoWhileStatement", "ForStatement"],
  mutate(node) {
    const forced = (test: Node | null, values: ReadonlyArray<"true" | "false">): Mutation[] =>
      test === null || isBooleanLiteral(test) ? [] : values.map((value) => mutation("ConditionalExpression", test, value));
    switch (node.type) {
      case "IfStatement":
      case "ConditionalExpression":
        return forced(node.test, ["true", "false"]);
      case "WhileStatement":
      case "DoWhileStatement":
      case "ForStatement":
        return forced(node.test, ["false"]);
      default:
        return [];
    }
  },
};

export const isDirective = (node: Node): boolean =>
  node.type === "ExpressionStatement" && typeof (node as { directive?: unknown }).directive === "string";

const FUNCTION_TYPES = new Set<string>(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);

/** Empties non-empty blocks: function bodies, branches, loops, `try`/`catch`. */
export const blockStatement: Mutator = {
  name: "BlockStatement",
  nodeTypes: ["BlockStatement"],
  mutate(node, context) {
    if (node.type !== "BlockStatement" || node.body.length === 0) return [];
    // Directives (`"use strict"`) must stay first in their body.
    if (node.body.some(isDirective)) return [];
    // A constructor that calls `super()` throws without it: noise, not a test gap.
    const owner = context.ancestors.at(-2);
    if (context.parent !== undefined && FUNCTION_TYPES.has(context.parent.type) && owner?.type === "MethodDefinition" && owner.kind === "constructor") {
      return [];
    }
    return [mutation("BlockStatement", node, "{}", "block")];
  },
};
