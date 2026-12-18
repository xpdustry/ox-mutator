import { expect, it } from "vitest";

import { countUp, isReady, waitFor } from "./loop.ts";

it("counts up", () => expect(countUp(3)).toBe(3));
it("waits until ready", async () => expect(await waitFor(isReady)).toBe("ready"));
