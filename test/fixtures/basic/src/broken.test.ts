import { expect, it } from "vitest";

import { clamp } from "./math.ts";

// Fails without any mutant: ox-mutator must refuse to report on it.
it("expects the wrong thing", () => expect(clamp(1, 0, 2)).toBe(2));
