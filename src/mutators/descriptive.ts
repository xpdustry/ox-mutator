import type { CallExpression, Node } from "oxc-parser";

import type { NodeContext } from "./types.ts";

/**
 * What only describes a program: log lines, span names, annotations, service and error tags,
 * error messages. Mutating them changes no decision, so it only adds survivors to wade through.
 */

/** A callee as `Module.member`, the module resolved through the file's Effect imports. */
export const calleeName = (callee: Node, context: NodeContext): string | undefined => {
  if (callee.type === "Identifier") return context.effect.modules.get(callee.name) ?? callee.name;
  if (callee.type === "CallExpression") {
    // `Context.Service<Self, Shape>()("app/Users")`: the inner call names the outer one.
    const inner = calleeName(callee.callee, context);
    return inner === undefined ? undefined : `${inner}()`;
  }
  if (callee.type !== "MemberExpression" || callee.computed || callee.property.type !== "Identifier") return undefined;
  const object = callee.object.type === "Identifier" ? (context.effect.modules.get(callee.object.name) ?? callee.object.name) : "*";
  return `${object}.${callee.property.name}`;
};

/** Calls that only log or annotate: nothing inside them is mutated. */
const LOGGING = /^(?:Effect\.(?:log\w*|annotate\w*)|Console\.\w+|console\.\w+|\*\.(?:annotations|annotate|annotateKey))$/u;

/** Calls whose string arguments name or describe: spans, metrics, tags, die messages. */
const DESCRIBING =
  /^(?:Effect\.(?:withSpan|withLogSpan|withParentSpan|useSpan|makeSpan|fn|fnUntraced|dieMessage)|Metric\.\w+|Layer\.span)$|(?:^|\.)(?:Service|Tag|GenericTag|Reference|TaggedError|TaggedClass|TaggedRequest|ErrorClass|Class|Opaque)(?:\(\))?$/u;

/** Errors by their class name: what they are given is a message. */
const ERROR_CLASS = /(?:Error|Exception|Failure|Defect|Fault)$/u;

const CAPITALIZED = /^[A-Z][a-z']*[,:]?$/u;
const LOWERCASE_WORD = /^[a-z][a-z'-]*[,.:;!?]?$/u;

/**
 * Prose for a person, such as `"Path must start with /."` or `"Pick 301, 302, 307 or 308."`: three
 * words or more, a capitalized first one, and a sentence's ending or lowercase words. `"Bearer "`,
 * `"GET /api"` and `"SELECT id FROM t"` are data.
 */
const isSentence = (text: string): boolean => {
  const words = text.trim().split(/\s+/u);
  if (words.length < 3 || !CAPITALIZED.test(words[0] ?? "")) return false;
  return /[.!?]$/u.test(text.trim()) || words.filter((word) => LOWERCASE_WORD.test(word)).length >= 2;
};

export const isLoggingCall = (node: Node, context: NodeContext): boolean =>
  node.type === "CallExpression" && LOGGING.test(calleeName(node.callee, context) ?? "");

/** Nodes a string's value flows through to the call it describes. */
const PASS_THROUGH = new Set<string>([
  "TemplateLiteral",
  "ObjectExpression",
  "ArrayExpression",
  "ConditionalExpression",
  "LogicalExpression",
  "BinaryExpression",
  "SpreadElement",
  "TSAsExpression",
  "TSSatisfiesExpression",
]);

const inArguments = (call: CallExpression | Extract<Node, { type: "NewExpression" }>, node: Node): boolean =>
  call.arguments.some((argument) => argument.start <= node.start && node.end <= argument.end);

/** Whether the string or template `node` only describes, by where it sits or how it reads. */
export const isDescriptiveString = (node: Node, text: string, context: NodeContext): boolean => {
  if (isSentence(text)) return true;
  let child = node;
  /** Whether the string sits in an object or array rather than being a whole argument. */
  let nested = false;
  for (let index = context.ancestors.length - 1; index >= 0; index--) {
    const ancestor = context.ancestors[index];
    if (ancestor === undefined) return false;
    if (ancestor.type === "Property") {
      if (ancestor.value !== child) return false;
      if (!ancestor.computed && ancestor.key.type === "Identifier" && ancestor.key.name === "message") return true;
      nested = true;
    } else if (ancestor.type === "NewExpression") {
      // `new NotFound("message")`; in `new Invalid({ field: "email" })` the field is data.
      if (!inArguments(ancestor, child) || nested) return false;
      const name = ancestor.callee.type === "Identifier" ? ancestor.callee.name : calleeName(ancestor.callee, context);
      return ERROR_CLASS.test(name ?? "");
    } else if (ancestor.type === "CallExpression") {
      if (!inArguments(ancestor, child)) return false;
      const name = calleeName(ancestor.callee, context) ?? "";
      return DESCRIBING.test(name) || LOGGING.test(name);
    } else if (!PASS_THROUGH.has(ancestor.type)) {
      return false;
    } else if (ancestor.type === "ArrayExpression") {
      nested = true;
    }
    child = ancestor;
  }
  return false;
};
