import { expect, it } from "vitest";

import { attemptsOf, label, modeOf } from "./mode.ts";

// The slow path runs but is never checked: its mutants survive, though `"slow" -> ""` can't compile.
it("is fast when asked", () => expect(modeOf(true)).toBe("fast"));
it("labels fast as quick", () => expect(label("fast")).toBe("quick"));
it("answers without a flag", () => expect(typeof modeOf(undefined)).toBe("string"));

// Only the cap is checked: `asked > limit -> true` leaves `return asked` unreachable, which is lint, not a type error.
it("caps attempts", () => expect(attemptsOf(5)).toBe(3));
