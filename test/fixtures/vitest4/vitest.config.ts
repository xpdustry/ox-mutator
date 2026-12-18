import { defineConfig } from "vitest/config";

// How many times ox-mutator's run evaluated this file.
const loads = globalThis as { oxmConfigLoads?: number };
loads.oxmConfigLoads = (loads.oxmConfigLoads ?? 0) + 1;

export default defineConfig({
  test: {
    projects: [
      { extends: true, test: { name: "unit", include: ["src/**/*.test.ts"], exclude: ["src/**/*.dom.test.ts"] } },
      {
        extends: true,
        // Starting this project fails: it must never start for unit test files.
        plugins: [{ name: "dom-only", configResolved: () => { throw new Error("the dom project started"); } }],
        test: { name: "dom", include: ["src/**/*.dom.test.ts"] },
      },
    ],
  },
});
