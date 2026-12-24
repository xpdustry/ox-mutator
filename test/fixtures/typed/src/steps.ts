import type { Mode } from "./mode.ts";

function* ready(): Generator<number, boolean> {
  return (yield 1) !== undefined;
}

/** Without its `!`, `forced || yield* ready()` doesn't parse. */
export function* blocked(forced: boolean): Generator<number, boolean> {
  return forced || !(yield* ready());
}

export const fallback = (): Mode => "slow";
