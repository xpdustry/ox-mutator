import { expect, it } from "vitest";

import { next } from "./gate.ts";
import "./wait.ts";

it("counts", () => expect(next(1)).toBe(2));
