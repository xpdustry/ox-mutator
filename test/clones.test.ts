import { describe, expect, it } from "vitest";

import { cloneOf, planClones, unclone, type ClonePlan } from "../src/clones.ts";
import { generateMutants } from "../src/generate.ts";

const plan = (source: string, file = "/repo/src/Foo.ts"): ClonePlan | string => planClones(file, source, generateMutants(file, source));
const planned = (source: string, file?: string): ClonePlan => {
  const result = plan(source, file);
  if (typeof result === "string") throw new Error(result);
  return result;
};

describe("planClones", () => {
  it("names clones next to the original, and reads them back as it", () => {
    expect(cloneOf("/repo/src/Foo.tsx", 12)).toBe("/repo/src/Foo.__oxm_12__.tsx");
    expect(unclone("src/Foo.__oxm_12__.tsx: TS2322: Type 'import(\"./Foo.__oxm_check__\")'")).toBe("src/Foo.tsx: TS2322: Type 'import(\"./Foo\")'");
  });

  it("clones the file once unmutated and once per mutant", () => {
    const source = 'import { x } from "./x.js";\nexport const a = x > 1;\n';
    const mutants = generateMutants("/repo/src/Foo.ts", source);
    const result = planned(source);
    expect([...result.ids.values()]).toEqual([0, ...mutants.map((mutant) => mutant.id)]);
    expect(result.clones.get(cloneOf("/repo/src/Foo.ts", 0))).toBe(source);
    for (const mutant of mutants) {
      expect(result.clones.get(cloneOf("/repo/src/Foo.ts", mutant.id))).toBe(`import { x } from "./x.js";\nexport const a = ${mutant.replacement};\n`);
    }
  });

  it("asserts each clone's exports, one line per mutant", () => {
    const check = planned("type Local = { a: number };\nexport type Shape = { b: number };\nexport const a: number = 1 > 2 ? 1 : 2;\nexport { type Local };\n").check;
    expect(check?.path).toBe("/repo/src/Foo.__oxm_check__.ts");
    expect(check?.source).toContain('import type * as __oxm from "./Foo.js";');
    expect(check?.source).toContain("__OxmSame<[typeof __oxm, __oxm.Shape, __oxm.Local], [typeof __oxm2, __oxm2.Shape, __oxm2.Local]>");
    const lines = check?.source.split("\n") ?? [];
    for (const [line, id] of check?.lines ?? []) expect(lines[line - 1]).toContain(`__OxmSame${id} = `);
    expect([...(check?.lines.values() ?? [])]).toEqual([0, ...generateMutants("/repo/src/Foo.ts", "export const a: number = 1 > 2 ? 1 : 2;\n").map((mutant) => mutant.id)]);
  });

  it("imports with .ts specifiers when the file does", () => {
    expect(planned('import { x } from "./x.ts";\nexport const a = x > 1;\n').check?.source).toContain('from "./Foo.ts"');
    expect(planned('export const a = 1 > 2;\n', "/repo/src/Foo.mts").check?.source).toContain('from "./Foo.mjs"');
  });

  it("needs no check when nothing is exported", () => {
    expect(planned('import { x } from "./x.js";\nconsole.info(x > 1);\n').check).toBeUndefined();
  });

  it("refuses what clones can't share a program with, or a check can't compare", () => {
    expect(plan("const a = 1 > 2;\n")).toBe("a script, not a module");
    expect(plan("export const a = 1 > 2;\ndeclare global {\n  var b: number;\n}\n")).toBe("declares a namespace or augments a module");
    expect(plan("export namespace N {\n  export const a = 1 > 2;\n}\n")).toBe("declares a namespace or augments a module");
    expect(plan('import * as self from "./Foo.js";\nexport const a = 1 > 2;\n')).toBe("imports itself");
    expect(plan("const a = 1 > 2;\nexport type Of<T> = T | typeof a;\n")).toBe("exports a generic type that may depend on values");
    expect(plan("export const a = 1 > 2;\n", "/repo/src/Foo.js")).toBe("not a TypeScript module");
    expect(plan("export const a = 1 > 2;\n", "/repo/src/Foo.d.ts")).toBe("not a TypeScript module");
    // A generic type that can't depend on values is fine.
    expect(typeof plan("export const a = 1 > 2;\nexport type Box<T> = { value: T };\n")).toBe("object");
  });
});
