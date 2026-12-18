import type { Node } from "oxc-parser";

import { isDirective } from "./control.ts";
import { isDescriptiveString } from "./descriptive.ts";
import { mutation } from "./operators.ts";
import { regexMutations } from "./regex.ts";
import type { Mutator, NodeContext } from "./types.ts";

/** Where a string is syntax rather than data: module specifiers, keys, directives, JSX attributes. */
const isStructuralString = (context: NodeContext): boolean => {
  const { parent, key } = context;
  if (parent === undefined) return false;
  switch (parent.type) {
    case "ImportDeclaration":
    case "ExportAllDeclaration":
    case "ExportNamedDeclaration":
    case "ImportExpression":
    case "ImportAttribute":
    case "ImportSpecifier":
    case "ExportSpecifier":
    case "JSXAttribute":
      return true;
    case "Property":
    case "PropertyDefinition":
    case "MethodDefinition":
    case "AccessorProperty":
      return key === "key" && !parent.computed;
    case "ExpressionStatement":
      return isDirective(parent);
    case "CallExpression":
      // `require("x")`
      return parent.callee.type === "Identifier" && parent.callee.name === "require";
    default:
      return false;
  }
};

export const stringLiteral: Mutator = {
  name: "StringLiteral",
  nodeTypes: ["Literal", "TemplateLiteral"],
  mutate(node, context) {
    if (node.type === "Literal") {
      if (typeof node.value !== "string" || isStructuralString(context)) return [];
      if (isDescriptiveString(node, node.value, context)) return [];
      return [mutation("StringLiteral", node, node.value === "" ? '"ox-mutator"' : '""')];
    }
    if (node.type !== "TemplateLiteral" || context.parent?.type === "TaggedTemplateExpression") return [];
    const text = node.quasis.map((quasi) => quasi.value.cooked ?? quasi.value.raw).join("${}");
    if (isDescriptiveString(node, text, context)) return [];
    const empty = node.expressions.length === 0 && node.quasis.every((quasi) => quasi.value.raw === "");
    return [mutation("StringLiteral", node, empty ? "`ox-mutator`" : "``")];
  },
};

const isArrayConstructor = (node: Node): boolean => node.type === "Identifier" && node.name === "Array";

export const arrayDeclaration: Mutator = {
  name: "ArrayDeclaration",
  nodeTypes: ["ArrayExpression", "NewExpression", "CallExpression"],
  mutate(node, context) {
    if (node.type === "ArrayExpression") {
      return node.elements.length === 0 ? [] : [mutation("ArrayDeclaration", node, "[]")];
    }
    if ((node.type === "NewExpression" || node.type === "CallExpression") && isArrayConstructor(node.callee)) {
      if (node.arguments.length === 0) return [];
      const callee = context.source.slice(node.callee.start, node.callee.end);
      return [mutation("ArrayDeclaration", node, node.type === "NewExpression" ? `new ${callee}()` : `${callee}()`)];
    }
    return [];
  },
};

export const regex: Mutator = {
  name: "Regex",
  nodeTypes: ["Literal"],
  mutate(node) {
    if (node.type !== "Literal" || !("regex" in node)) return [];
    const { pattern, flags } = node.regex;
    return regexMutations(pattern, flags).map((mutated) => mutation("Regex", node, `/${mutated}/${flags}`));
  },
};
