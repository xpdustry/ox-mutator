import { expect, it } from "vitest";

import { makeFlag } from "./flag.ts";
import { spin } from "./spin.ts";

it("spins until done", () => expect(spin(makeFlag())).toBe("done"));
