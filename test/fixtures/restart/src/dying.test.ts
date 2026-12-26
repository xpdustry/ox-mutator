import { expect, it } from "vitest";

import { add, multiply, subtract } from "./sums.ts";

it("adds, or takes the worker down", () => {
  if (add(1, 2) !== 3) process.kill(process.pid, "SIGKILL");
});
it("subtracts", () => expect(subtract(3, 2)).toBe(1));
it("multiplies", () => expect(multiply(3, 2)).toBe(6));
