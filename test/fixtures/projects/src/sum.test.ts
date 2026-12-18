import { expect, it } from "vitest";

import { sum } from "./sum.ts";

it("adds", () => expect(sum([1, 2, 3])).toBe(6));
