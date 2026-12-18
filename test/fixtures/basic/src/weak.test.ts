import { expect, it } from "vitest";

import { clamp, total } from "./math.ts";

// Only checks that the functions answer: most mutants survive these.
it("answers", () => {
  expect(typeof clamp(1, 0, 2)).toBe("number");
  expect(typeof total([])).toBe("number");
});
