import { expect, it } from "vitest";

import { greet } from "./messages.ts";

it("greets", () => expect(greet("Ann")).toBe("Hello, Ann"));
