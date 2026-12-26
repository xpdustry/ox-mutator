import { expect, it } from "vitest";

import { add } from "./sums.ts";

it("adds, or leaves a rejection behind", async () => {
  if (add(1, 2) !== 3) void Promise.reject(new Error("wrong sum"));
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(true).toBe(true);
});
