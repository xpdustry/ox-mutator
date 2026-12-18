import { Data, Effect, Option } from "effect";

export class Overdrawn extends Data.TaggedError("Overdrawn")<{ readonly balance: number }> {}
export class Missing extends Data.TaggedError("Missing")<{}> {}

export const withdraw = Effect.fn("Accounts.withdraw")(function* (balance: number, amount: number) {
  if (amount > balance) return yield* new Overdrawn({ balance });
  yield* Effect.log("withdrawing");
  return balance - amount;
});

/** The balance after a withdrawal, or the balance unchanged when it would overdraw. */
export const safeWithdraw = (balance: number, amount: number) =>
  withdraw(balance, amount).pipe(Effect.catchTag("Overdrawn", () => Effect.succeed(balance)));

export const find = (accounts: ReadonlyMap<string, number>, id: string) =>
  Effect.succeed(Option.fromUndefinedOr(accounts.get(id))).pipe(
    Effect.filterOrFail(Option.isSome, () => new Missing()),
    Effect.map((found) => found.value),
    // No test is slow enough to need this: dropping it survives.
    Effect.timeout("1 second"),
  );

export const record = (entries: Array<number>, amount: number) =>
  Effect.gen(function* () {
    yield* Effect.sync(() => entries.push(amount));
    return amount;
  });

export const refuse = (reason: string) => Effect.fail(new Missing()).pipe(Effect.as(reason));
