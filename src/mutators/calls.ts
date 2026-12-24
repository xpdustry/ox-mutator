import type { CallExpression, ChainExpression, Node } from "oxc-parser";

import { splice } from "./operators.ts";
import type { Mutation, Mutator, NodeContext } from "./types.ts";

/** Calls whose removal leaves their receiver: `x.trim()` becomes `x`. */
const DROPPED = new Set<string>([
  "trim",
  "trimStart",
  "trimEnd",
  "toLowerCase",
  "toUpperCase",
  "toLocaleLowerCase",
  "toLocaleUpperCase",
  "filter",
  "sort",
  "reverse",
  "slice",
  "substring",
]);

/** Calls replaced by their counterpart: `x.some(f)` becomes `x.every(f)`. */
const SWAPPED = new Map([
  ["startsWith", "endsWith"],
  ["endsWith", "startsWith"],
  ["some", "every"],
  ["every", "some"],
  ["min", "max"],
  ["max", "min"],
]);

const methodOf = (call: CallExpression): { name: string; property: Node; object: Node } | undefined => {
  const callee = call.callee;
  if (callee.type !== "MemberExpression" || callee.computed || callee.property.type !== "Identifier") return undefined;
  if (callee.object.type === "Super") return undefined;
  return { name: callee.property.name, property: callee.property, object: callee.object };
};

/**
 * Whether `call` sits inside an optional chain without being its outermost link: wrapping it in a
 * ternary would cut the chain, so `a?.b.trim().length` with `a` nullish would throw.
 */
const insideChain = (call: CallExpression, context: NodeContext): boolean => {
  let child: Node = call;
  for (let index = context.ancestors.length - 1; index >= 0; index--) {
    const ancestor = context.ancestors[index];
    if (ancestor === undefined) return false;
    if (ancestor.type === "ChainExpression") return ancestor.expression !== call;
    const link =
      (ancestor.type === "MemberExpression" && ancestor.object === child) ||
      (ancestor.type === "CallExpression" && ancestor.callee === child) ||
      (ancestor.type === "TSNonNullExpression" && ancestor.expression === child);
    if (!link) return false;
    child = ancestor;
  }
  return false;
};

export const methodExpression: Mutator = {
  name: "MethodExpression",
  nodeTypes: ["CallExpression"],
  mutate(node, context) {
    if (node.type !== "CallExpression") return [];
    const method = methodOf(node);
    if (method === undefined || insideChain(node, context)) return [];
    const { object } = method;
    if (object.type === "Identifier" && (context.namespaces.has(object.name) || context.effect.modules.has(object.name))) return [];
    const { source } = context;
    const at = (replacement: string): Mutation => ({
      mutator: "MethodExpression",
      kind: "expression",
      start: node.start,
      end: node.end,
      replacement,
    });
    if (DROPPED.has(method.name)) {
      const { parent } = context;
      if ((parent?.type === "CallExpression" || parent?.type === "NewExpression") && parent.callee === node) return [];
      if (parent?.type === "TaggedTemplateExpression" && parent.tag === node) return [];
      const receiver = source.slice(object.start, object.end);
      return [at(node.start < object.start ? `(${receiver})` : receiver)];
    }
    const swapped = SWAPPED.get(method.name);
    if (swapped === undefined) return [];
    if ((method.name === "min" || method.name === "max") && !(object.type === "Identifier" && object.name === "Math")) {
      return [];
    }
    return [at(splice(source, node, method.property.start, method.property.end, swapped))];
  },
};

/** The `?.` tokens of a chain, outermost first, with the text that replaces each. */
const optionalLinks = (chain: ChainExpression, source: string): Array<{ start: number; end: number; text: string }> => {
  const links: Array<{ start: number; end: number; text: string }> = [];
  let node: Node = chain.expression;
  for (;;) {
    if (node.type === "MemberExpression") {
      if (node.optional) {
        const at = source.indexOf("?.", node.object.end);
        if (at !== -1 && at < node.property.start) links.push({ start: at, end: at + 2, text: node.computed ? "" : "." });
      }
      node = node.object;
    } else if (node.type === "CallExpression") {
      if (node.optional) {
        const at = source.indexOf("?.", node.callee.end);
        if (at !== -1) links.push({ start: at, end: at + 2, text: "" });
      }
      node = node.callee;
    } else if (node.type === "TSNonNullExpression") {
      node = node.expression;
    } else {
      return links;
    }
  }
};

export const optionalChaining: Mutator = {
  name: "OptionalChaining",
  nodeTypes: ["ChainExpression"],
  mutate(node, context) {
    if (node.type !== "ChainExpression") return [];
    // A ternary around a callee, tag or `delete` operand would change `this` or what is deleted.
    const { parent } = context;
    if (parent?.type === "CallExpression" && parent.callee === node) return [];
    if (parent?.type === "TaggedTemplateExpression" && parent.tag === node) return [];
    if (parent?.type === "UnaryExpression" && parent.operator === "delete") return [];
    return optionalLinks(node, context.source).map((link) => ({
      mutator: "OptionalChaining",
      kind: "expression",
      start: node.start,
      end: node.end,
      replacement: splice(context.source, node, link.start, link.end, link.text),
    }));
  },
};
