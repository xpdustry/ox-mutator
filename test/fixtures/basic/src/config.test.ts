import { expect, it } from "vitest";

import { DEBUG, isStatus, SEGMENT } from "./config.ts";

it("knows redirect statuses", () => {
  expect(isStatus(301)).toBe(true);
  expect(isStatus(200)).toBe(false);
});

it("matches whole lowercase segments", () => {
  expect(SEGMENT.test("api")).toBe(true);
  expect(SEGMENT.test("API")).toBe(false);
  expect(SEGMENT.test("a-pi")).toBe(false);
  expect(SEGMENT.test("")).toBe(false);
});

it("is quiet", () => expect(DEBUG).toBe(false));
