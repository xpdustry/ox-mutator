import { expect, it } from "vitest";

import { add } from "./sums.ts";

// Reports nothing for longer than the run's `--timeout`, mutant or not.
it("takes its time", { timeout: 20_000 }, () => {
  const end = performance.now() + Number(process.env["BUSY_MS"] ?? 3_500);
  while (performance.now() < end) {
    // busy
  }
  expect(add(1, 1)).toBeTypeOf("number");
});
