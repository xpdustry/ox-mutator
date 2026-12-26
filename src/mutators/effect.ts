import type { CallExpression, MemberExpression, Node } from "oxc-parser";

import { hasExport } from "../effect.ts";
import { calleeName, isLoggingCall } from "./descriptive.ts";
import { mutation } from "./operators.ts";
import type { Mutation, Mutator, NodeContext } from "./types.ts";

/**
 * Mutators for Effect programs, recognized through the file's `effect` imports whatever they are
 * named locally. A replacement that names an export, such as `Effect.void`, is only made when the
 * project's installed Effect has it.
 */

/** `module` and `name` of a member such as `Effect.fail`, when the object is an Effect import. */
const effectMember = (node: Node, context: NodeContext): { module: string; name: string; object: string } | undefined => {
  if (node.type !== "MemberExpression" || node.computed || node.object.type !== "Identifier" || node.property.type !== "Identifier") {
    return undefined;
  }
  const module = context.effect.modules.get(node.object.name);
  return module === undefined ? undefined : { module, name: node.property.name, object: node.object.name };
};

const effectCall = (node: Node, context: NodeContext, names: ReadonlySet<string>) => {
  if (node.type !== "CallExpression") return undefined;
  const member = effectMember(node.callee, context);
  return member?.module === "Effect" && names.has(member.name) ? member : undefined;
};

const TRACED = new Set(["fn", "fnUntraced"]);

/** `Effect.fn("name")` or `Effect.fn` itself: what is called with `(body, ...pipeables)`. */
const isTraced = (callee: Node, context: NodeContext): boolean => {
  if (effectCall(callee, context, TRACED) !== undefined) return true;
  const member = effectMember(callee, context);
  return member?.module === "Effect" && TRACED.has(member.name);
};

/**
 * Where the body is in `Effect.fn("name")(body, ...pipeables)`, `Effect.fn(body, ...pipeables)` or
 * `Effect.fn({ self: this }, body, ...pipeables)`. `Effect.fn("name", options)` has none.
 */
const bodyIndex = (call: CallExpression, context: NodeContext): number => {
  const generatorIn = ({ arguments: given }: CallExpression) => given.findIndex((argument) => argument.type === "FunctionExpression" && argument.generator);
  const generator = generatorIn(call);
  if (generator !== -1) return generator;
  // `Effect.fn(body)(user, id)` calls the function; `Effect.fn(name, options)(body)` makes one.
  if (call.callee.type === "CallExpression" && generatorIn(call.callee) !== -1) return call.arguments.length;
  const outer = context.ancestors.at(-2);
  if (outer?.type === "CallExpression" && outer.callee === call) return call.arguments.length;
  const [first] = call.arguments;
  if (first?.type === "Literal" || first?.type === "TemplateLiteral") return call.arguments.length;
  return first?.type === "ObjectExpression" ? 1 : 0;
};

/** Whether `call` is a pipeable step: an argument of `.pipe(…)`, `pipe(x, …)` or `Effect.fn(…)(body, …)`. */
const isPipeable = (call: Node, context: NodeContext): boolean => {
  const parent = context.parent;
  if (parent?.type !== "CallExpression" || parent.callee === call) return false;
  const index = parent.arguments.indexOf(call as (typeof parent.arguments)[number]);
  if (index === -1) return false;
  const callee = parent.callee;
  if (callee.type === "MemberExpression" && !callee.computed && callee.property.type === "Identifier" && callee.property.name === "pipe") return true;
  if (callee.type === "Identifier" && context.effect.pipes.has(callee.name)) return index > 0;
  return isTraced(callee, context) && index > bodyIndex(parent, context);
};

/** The generator an `Effect.gen` or `Effect.fn` runs, when `node` sits directly in one. */
const inEffectGenerator = (context: NodeContext): boolean => {
  for (let index = context.ancestors.length - 1; index >= 0; index--) {
    const ancestor = context.ancestors[index];
    if (ancestor === undefined) return false;
    if (ancestor.type === "ArrowFunctionExpression" || ancestor.type === "FunctionDeclaration") return false;
    if (ancestor.type !== "FunctionExpression") continue;
    if (!ancestor.generator) return false;
    const call = context.ancestors[index - 1];
    if (call?.type !== "CallExpression") return false;
    const callee = call.callee;
    const direct = effectMember(callee, context);
    if (direct?.module === "Effect" && (direct.name === "gen" || TRACED.has(direct.name))) return true;
    return effectCall(callee, context, TRACED) !== undefined;
  }
  return false;
};

const FAILURES = new Set(["fail", "failSync", "failCause", "failCauseSync", "die", "dieSync", "dieMessage"]);

/** Failures that never happen: `Effect.fail(e)` becomes `Effect.void`, `yield* new NotFound()` nothing. */
export const effectFailure: Mutator = {
  name: "EffectFailure",
  nodeTypes: ["CallExpression", "YieldExpression"],
  mutate(node, context) {
    if (node.type === "YieldExpression") {
      // `yield* new Forbidden()`: a yieldable error fails the generator.
      return node.delegate && node.argument?.type === "NewExpression" ? [mutation("EffectFailure", node, "undefined")] : [];
    }
    const member = effectCall(node, context, FAILURES);
    if (member === undefined || !hasExport(context.effectApi, "Effect", "void")) return [];
    return [mutation("EffectFailure", node, `${member.object}.void`)];
  },
};

/** A step an Effect program takes for its effect alone, such as a write, skipped. */
export const effectStep: Mutator = {
  name: "EffectStep",
  nodeTypes: ["YieldExpression"],
  mutate(node, context) {
    if (node.type !== "YieldExpression" || !node.delegate || context.parent?.type !== "ExpressionStatement") return [];
    const step = node.argument;
    if (step === null || step.type === "NewExpression" || isLoggingCall(step, context)) return [];
    if (effectCall(step, context, FAILURES) !== undefined) return [];
    return inEffectGenerator(context) ? [mutation("EffectStep", node, "undefined")] : [];
  },
};

const FILTERS = new Set(["filterOrFail", "filterOrElse", "filterOrDie", "filterOrDieMessage"]);
const CONDITIONS = new Set(["when", "unless"]);

/** Guards that always let through: a filter's predicate always holds, a `when` always or never runs. */
export const effectGuard: Mutator = {
  name: "EffectGuard",
  nodeTypes: ["CallExpression"],
  mutate(node, context) {
    if (node.type !== "CallExpression") return [];
    const pipeable = isPipeable(node, context);
    const filter = effectCall(node, context, FILTERS);
    if (filter !== undefined) {
      const predicate = node.arguments[pipeable ? 0 : node.arguments.length >= 3 ? 1 : -1];
      return predicate === undefined || predicate.type === "SpreadElement" ? [] : [mutation("EffectGuard", predicate, "() => true")];
    }
    const condition = effectCall(node, context, CONDITIONS);
    if (condition === undefined) return [];
    const { object, name } = condition;
    const callee = node.callee as MemberExpression;
    // Effect 3 has both: swap them. Effect 4 has only `when`, on an Effect<boolean>: force it.
    if (hasExport(context.effectApi, "Effect", "when") && hasExport(context.effectApi, "Effect", "unless")) {
      const swapped = name === "when" ? "unless" : "when";
      return [mutation("EffectGuard", callee, `${object}.${swapped}`)];
    }
    const argument = node.arguments[pipeable ? 0 : node.arguments.length >= 2 ? 1 : -1];
    if (argument === undefined || argument.type === "SpreadElement" || !hasExport(context.effectApi, "Effect", "succeed")) return [];
    return [mutation("EffectGuard", argument, `${object}.succeed(true)`), mutation("EffectGuard", argument, `${object}.succeed(false)`)];
  },
};

/** Combinators that recover, observe, retry or bound an Effect: as a pipeable step, dropped. */
const COMBINATORS = new Set([
  "catch",
  "catchAll",
  "catchAllCause",
  "catchCause",
  "catchDefect",
  "catchIf",
  "catchSome",
  "catchTag",
  "catchTags",
  "catchFilter",
  "catchReason",
  "catchReasons",
  "orElse",
  "orElseFail",
  "orElseSucceed",
  "tap",
  "tapError",
  "tapErrorTag",
  "tapCause",
  "tapDefect",
  "retry",
  "retryOrElse",
  "timeout",
  "timeoutFail",
  "timeoutOption",
  "timeoutOrElse",
  "ensuring",
  "onError",
  "onExit",
  "onInterrupt",
]);

/** Pipeables of an `Effect.fn` whose loss shows in no behavior: names, annotations and a dropped value. */
const DESCRIPTIVE = /^Effect\.(?:withSpan|withLogSpan|log\w*|annotate\w*|asVoid)$/u;

/** A pipeable of an `Effect.fn`, by the function it is, calls or, as an arrow function, returns the call of. */
const pipeableName = (node: Node, context: NodeContext): string => {
  if (node.type === "ArrowFunctionExpression") return node.expression ? pipeableName(node.body, context) : "";
  if (node.type !== "CallExpression") return calleeName(node, context) ?? "";
  // `(effect, id) => effect.pipe(Effect.annotateLogs({ id }))` is its only step.
  const [step] = node.arguments;
  if (node.arguments.length === 1 && step !== undefined && calleeName(node.callee, context)?.endsWith(".pipe") === true) return pipeableName(step, context);
  return calleeName(node.callee, context) ?? "";
};

/** A `tap` that only logs: `Effect.tap(() => Effect.log("…"))` or `Effect.tap(Effect.log)`. */
const onlyLogs = (call: CallExpression, context: NodeContext): boolean => {
  const [first] = call.arguments;
  if (first === undefined) return false;
  if (first.type === "ArrowFunctionExpression" && first.expression) return isLoggingCall(first.body, context);
  return /^(?:Effect\.log\w*|Console\.\w+)$/u.test(calleeName(first, context) ?? "");
};

export const effectCombinator: Mutator = {
  name: "EffectCombinator",
  nodeTypes: ["CallExpression", "MemberExpression", "Identifier", "ArrowFunctionExpression", "FunctionExpression"],
  mutate(node, context) {
    if (!isPipeable(node, context)) return [];
    const combinator = effectCall(node, context, COMBINATORS);
    if (node.type === "CallExpression" && combinator !== undefined) {
      return combinator.name.startsWith("tap") && onlyLogs(node, context) ? [] : [mutation("EffectCombinator", node, "(self) => self")];
    }
    // Any other pipeable of an `Effect.fn`, such as a permission check or `Effect.uninterruptible`.
    const parent = context.parent;
    const traced = parent?.type === "CallExpression" && isTraced(parent.callee, context);
    if (!traced || DESCRIPTIVE.test(pipeableName(node, context))) return [];
    return [mutation("EffectCombinator", node, "(self) => self")];
  },
};

const PREDICATES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  Option: { isSome: "isNone", isNone: "isSome" },
  Either: { isRight: "isLeft", isLeft: "isRight" },
  Exit: { isSuccess: "isFailure", isFailure: "isSuccess" },
  Result: { isSuccess: "isFailure", isFailure: "isSuccess" },
};

/** `Option.isSome` ↔ `Option.isNone`, and the same for Either, Exit and Result. */
export const effectPredicate: Mutator = {
  name: "EffectPredicate",
  nodeTypes: ["MemberExpression"],
  mutate(node, context): Mutation[] {
    const member = effectMember(node, context);
    const swapped = member === undefined ? undefined : PREDICATES[member.module]?.[member.name];
    if (member === undefined || swapped === undefined || !hasExport(context.effectApi, member.module, swapped)) return [];
    return [mutation("EffectPredicate", node, `${member.object}.${swapped}`)];
  },
};
