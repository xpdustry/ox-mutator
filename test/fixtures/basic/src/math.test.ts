import { expect, it } from "vitest";

import { clamp, slug, total } from "./math.ts";

it("clamps below", () => expect(clamp(-5, 0, 10)).toBe(0));
it("clamps above", () => expect(clamp(50, 0, 10)).toBe(10));
it("keeps values inside", () => expect(clamp(5, 0, 10)).toBe(5));
it("sums", () => expect(total([1, 2, 3])).toBe(6));
it("slugs", () => expect(slug("  Hello ")).toBe("hello"));
