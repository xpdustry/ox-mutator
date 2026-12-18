import { Effect, Exit } from "effect";
import { expect, it } from "vitest";

import { find, record, refuse, safeWithdraw, withdraw } from "./accounts.ts";

it("withdraws within the balance", async () => expect(await Effect.runPromise(withdraw(10, 3))).toBe(7));

it("refuses to overdraw", async () => {
  const exit = await Effect.runPromiseExit(withdraw(10, 30));
  expect(Exit.isFailure(exit)).toBe(true);
});

it("keeps the balance when a withdrawal would overdraw", async () => {
  expect(await Effect.runPromise(safeWithdraw(10, 30))).toBe(10);
});

it("finds accounts, and fails on missing ones", async () => {
  const accounts = new Map([["a", 5]]);
  expect(await Effect.runPromise(find(accounts, "a"))).toBe(5);
  expect(Exit.isFailure(await Effect.runPromiseExit(find(accounts, "b")))).toBe(true);
});

it("records the amount", async () => {
  const entries: Array<number> = [];
  expect(await Effect.runPromise(record(entries, 4))).toBe(4);
  expect(entries).toEqual([4]);
});

it("refuses", async () => expect(Exit.isFailure(await Effect.runPromiseExit(refuse("no")))).toBe(true));
