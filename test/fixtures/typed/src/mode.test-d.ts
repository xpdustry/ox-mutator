import { expectTypeOf, it } from "vitest";

import { modeOf, type Mode } from "./mode.ts";

it("returns a mode", () => expectTypeOf(modeOf).returns.toEqualTypeOf<Mode>());
