import { describe, expect, it } from "vitest";

import type { EffectApi } from "../src/effect.ts";
import { generateMutants } from "../src/generate.ts";

/** The exports that matter, as Effect 3 and Effect 4 have them. */
const EFFECT_3: EffectApi = new Map([
  ["Effect", new Set(["void", "succeed", "when", "unless", "fail", "catchAll", "tap", "filterOrFail"])],
  ["Option", new Set(["isSome", "isNone"])],
  ["Either", new Set(["isLeft", "isRight"])],
  ["Exit", new Set(["isSuccess", "isFailure"])],
]);
const EFFECT_4: EffectApi = new Map([
  ["Effect", new Set(["void", "succeed", "when", "fail", "catch", "tap", "filterOrFail"])],
  ["Option", new Set(["isSome", "isNone"])],
  ["Exit", new Set(["isSuccess", "isFailure"])],
  ["Result", new Set(["isSuccess", "isFailure"])],
]);

const HEADER = 'import { Effect, Option, Either, Exit, Result, pipe } from "effect";\n';

const mutants = (body: string, api: EffectApi | undefined = EFFECT_4, header = HEADER) =>
  generateMutants("x.ts", header + body, { effectApi: api }).map((mutant) => `${mutant.mutator}: ${mutant.original} -> ${mutant.replacement}`);

const only = (prefix: string, body: string, api?: EffectApi, header?: string) =>
  mutants(body, api, header).filter((line) => line.startsWith(prefix));

describe("Effect mutators", () => {
  it("turn failures into success", () => {
    expect(only("EffectFailure", "const a = Effect.fail(new NotFound()); const b = Effect.die(oops); const c = Effect.succeed(1);")).toEqual([
      "EffectFailure: Effect.fail(new NotFound()) -> Effect.void",
      "EffectFailure: Effect.die(oops) -> Effect.void",
    ]);
    expect(only("EffectFailure", "const f = Effect.gen(function* () { if (bad) return yield* new Forbidden(); });")).toEqual([
      "EffectFailure: yield* new Forbidden() -> undefined",
    ]);
  });

  it("skip standalone steps of Effect generators, not logs, bindings or plain generators", () => {
    const body = `
      const save = Effect.fn("Users.save")(function* (user) {
        yield* Effect.log("saving");
        const id = yield* nextId;
        yield* repository.insert({ ...user, id });
        yield* audit(user);
        return id;
      });
      const run = Effect.gen(function* () { yield* notify; });
      function* plain() { yield* other(); }
    `;
    expect(only("EffectStep", body)).toEqual([
      "EffectStep: yield* repository.insert({ ...user, id }) -> undefined",
      "EffectStep: yield* audit(user) -> undefined",
      "EffectStep: yield* notify -> undefined",
    ]);
  });

  it("let guards through: filters always pass, when swaps on Effect 3 and is forced on Effect 4", () => {
    const body = "const a = effect.pipe(Effect.filterOrFail((n) => n > 0, () => new Negative())); const b = Effect.filterOrFail(effect, isAdult, deny); const c = task.pipe(Effect.when(enabled));";
    expect(only("EffectGuard", body, EFFECT_4)).toEqual([
      "EffectGuard: (n) => n > 0 -> () => true",
      "EffectGuard: isAdult -> () => true",
      "EffectGuard: enabled -> Effect.succeed(true)",
      "EffectGuard: enabled -> Effect.succeed(false)",
    ]);
    expect(only("EffectGuard", "const c = task.pipe(Effect.when(() => enabled)); const d = Effect.unless(task, () => off);", EFFECT_3)).toEqual([
      "EffectGuard: Effect.when -> Effect.unless",
      "EffectGuard: Effect.unless -> Effect.when",
    ]);
  });

  it("drop recovering and observing combinators in pipes, keep log taps and calls outside pipes", () => {
    const body = `
      const a = load.pipe(
        Effect.catchTag("NotFound", () => Effect.succeed(null)),
        Effect.tap((user) => cache.set(user)),
        Effect.tap(() => Effect.log("loaded")),
        Effect.retry(schedule),
        Effect.timeout("1 second"),
      );
      const b = pipe(load, Effect.catch(() => fallback));
      const c = Effect.tap(load, (user) => cache.set(user));
      const d = Effect.fn("Roles.update")(function* () { return 1; }, withPermission("ADMIN"), Effect.withSpan("x"));
    `;
    expect(only("EffectCombinator", body)).toEqual([
      'EffectCombinator: Effect.catchTag("NotFound", () => Effect.succeed(null)) -> (self) => self',
      "EffectCombinator: Effect.tap((user) => cache.set(user)) -> (self) => self",
      "EffectCombinator: Effect.retry(schedule) -> (self) => self",
      'EffectCombinator: Effect.timeout("1 second") -> (self) => self',
      "EffectCombinator: Effect.catch(() => fallback) -> (self) => self",
      'EffectCombinator: withPermission("ADMIN") -> (self) => self',
    ]);
  });

  it("drop every pipeable of Effect.fn and Effect.fnUntraced, called or not, but those that only describe", () => {
    const body = `
      const a = Effect.fn("a")(function* () {}, Effect.uninterruptible, withRetries);
      const b = Effect.fnUntraced(function* () {}, Effect.uninterruptible, Effect.scoped);
      const c = Effect.fn({ self: this }, function* () {}, locks.exclusive);
      const d = Effect.fn("d")(body, (effect, id) => locks.withLock(id, effect), Effect.provideService(Clock, clock));
      const e = Effect.fn("e")(body, Effect.asVoid, (effect, id) => Effect.annotateLogs(effect, { id }), (effect, id) => effect.pipe(Effect.withSpan(id)));
      const f = Effect.fn("f", options);
      const g = Effect.fn("g", spanOptions());
      const h = load.pipe(Effect.uninterruptible);
      const i = Effect.fn(name, options)(function* () {}, function (effect) { return retried(effect); });
      const j = Effect.fnUntraced(self, function* () {}, Effect.interruptible);
      const k = Effect.fn(function* () {}, Effect.interruptible)(user, id);
    `;
    expect(only("EffectCombinator", body)).toEqual([
      "EffectCombinator: Effect.uninterruptible -> (self) => self",
      "EffectCombinator: withRetries -> (self) => self",
      "EffectCombinator: Effect.uninterruptible -> (self) => self",
      "EffectCombinator: Effect.scoped -> (self) => self",
      "EffectCombinator: locks.exclusive -> (self) => self",
      "EffectCombinator: (effect, id) => locks.withLock(id, effect) -> (self) => self",
      "EffectCombinator: Effect.provideService(Clock, clock) -> (self) => self",
      "EffectCombinator: function (effect) { return retried(effect); } -> (self) => self",
      "EffectCombinator: Effect.interruptible -> (self) => self",
      "EffectCombinator: Effect.interruptible -> (self) => self",
    ]);
  });

  it("swap Option, Either, Exit and Result predicates the installed Effect has", () => {
    const body = "f(Option.isSome(a), xs.filter(Option.isNone), Either.isRight(e), Exit.isSuccess(x), Result.isFailure(r));";
    expect(only("EffectPredicate", body, EFFECT_4)).toEqual([
      "EffectPredicate: Option.isSome -> Option.isNone",
      "EffectPredicate: Option.isNone -> Option.isSome",
      "EffectPredicate: Exit.isSuccess -> Exit.isFailure",
      "EffectPredicate: Result.isFailure -> Result.isSuccess",
    ]);
    // Either only exists in Effect 3.
    expect(only("EffectPredicate", "f(Either.isRight(e));", EFFECT_3)).toEqual(["EffectPredicate: Either.isRight -> Either.isLeft"]);
  });

  it("recognize Effect under any local name, and nothing without an Effect import", () => {
    const aliased = 'import * as E from "effect/Effect";\nimport * as O from "effect/Option";\n';
    expect(only("Effect", "const a = E.fail(x); const b = O.isSome(y);", EFFECT_4, aliased)).toEqual([
      "EffectFailure: E.fail(x) -> E.void",
      "EffectPredicate: O.isSome -> O.isNone",
    ]);
    expect(only("Effect", "const a = Effect.fail(x); const b = Option.isSome(y);", EFFECT_4, "")).toEqual([]);
  });

  it("can be turned off", () => {
    const names = generateMutants("x.ts", `${HEADER}const a = Effect.fail(x);`, {
      effectApi: EFFECT_4,
      mutators: new Set(["StringLiteral"]),
    });
    expect(names).toEqual([]);
  });
});

describe("descriptive strings", () => {
  const strings = (body: string) => only("StringLiteral", body);

  it("are skipped in spans, logs, annotations, tags and error messages", () => {
    const body = `
      const a = Effect.fn("Users.list")(function* () {});
      const b = effect.pipe(Effect.withSpan("load user"), Effect.annotateLogs("user", id));
      const c = Effect.logInfo(\`loaded \${n} users\`);
      console.warn("careful");
      const d = Schema.String.annotations({ title: "name" });
      class Users extends Context.Service<Users, Shape>()("app/Users") {}
      class NotFound extends Schema.TaggedError<NotFound>()("NotFound", {}) {}
      const e = new Error("boom");
      const f = new ValidationError({ message: "bad input", field: "email" });
      const g = Effect.fail(new Forbidden({ message: "no" }));
    `;
    // Only the field name is data.
    expect(strings(body)).toEqual(['StringLiteral: "email" -> ""']);
  });

  it("are skipped when they read as sentences, kept when they are data", () => {
    const prose = ['"Path must start with /."', '"Pick 301, 302, 307 or 308."', '"Check for updates first"', "`Redirect URL must be at most ${n} characters.`"];
    const data = ['"start"', '"GET"', '"a b"', '"Bearer "', '"GET /api/users"', '"SELECT id FROM roles"', '"Hello World"', '"No"'];
    const source = [...prose, ...data].map((text, index) => `const s${index} = ${text};`).join(" ");
    expect(strings(source)).toEqual(data.map((text) => `StringLiteral: ${text} -> ""`));
  });

  it("leave nothing inside a log call to mutate", () => {
    expect(mutants("const a = Effect.log(`n=${a + b}`, x > 1 ? 'big' : 'small');")).toEqual([]);
  });
});
