import type { Mode } from "./mode.ts";

function* ready(): Generator<number, boolean> {
  return (yield 1) !== undefined;
}

/** Without its `!`, `forced || yield* ready()` doesn't parse. */
export function* stalled(forced: boolean): Generator<number, boolean> {
  return forced || !(yield* ready());
}

export const preferred = (): Mode => "fast";
