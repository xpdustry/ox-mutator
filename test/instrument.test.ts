import { parseSync } from "oxc-parser";
import { afterEach, describe, expect, it } from "vitest";

import { generateMutants, type Mutant } from "../src/generate.ts";
import { ACTIVE_GLOBAL, COVER_GLOBAL, instrument, LOADING_GLOBAL } from "../src/instrument.ts";

const scope = globalThis as unknown as Record<string, unknown>;

afterEach(() => {
  delete scope[ACTIVE_GLOBAL];
  delete scope[COVER_GLOBAL];
  delete scope[LOADING_GLOBAL];
});

/** Runs a script that declares `result` and returns it. */
const evaluate = (code: string): unknown => new Function(`${code}\nreturn result;`)();

const apply = (source: string, mutant: Mutant): string =>
  source.slice(0, mutant.start) + mutant.replacement + source.slice(mutant.end);

/** Every mutant of the switched module behaves exactly like the textually mutated source. */
const differential = (source: string) => {
  const mutants = generateMutants("x.js", source);
  const { code, skipped } = instrument(source, mutants);
  expect(skipped).toEqual([]);
  expect(parseSync("x.js", code).errors).toEqual([]);
  scope[ACTIVE_GLOBAL] = 0;
  expect(evaluate(code)).toEqual(evaluate(source));
  for (const mutant of mutants) {
    scope[ACTIVE_GLOBAL] = mutant.id;
    let expected: unknown;
    let actual: unknown;
    try {
      expected = evaluate(apply(source, mutant));
    } catch (error) {
      expected = `throws ${(error as Error).constructor.name}`;
    }
    try {
      actual = evaluate(code);
    } catch (error) {
      actual = `throws ${(error as Error).constructor.name}`;
    }
    expect(actual, `mutant ${mutant.id} ${mutant.mutator}: ${mutant.original} -> ${mutant.replacement}`).toEqual(expected);
  }
  return mutants;
};

describe("instrument", () => {
  it("switches nested expression mutants exactly like the mutated source", () => {
    const mutants = differential(`
      const score = (a, b) => {
        if (a > b && b >= 0) return a - b * 2;
        const parts = [a, b].filter((x) => x % 2 === 0);
        let n = 0;
        for (const part of parts) n += part;
        return n + (a < 0 ? -a : +b);
      };
      const result = [score(5, 1), score(-3, 4), score(2, 2), score(0, -1)];
    `);
    expect(mutants.length).toBeGreaterThan(20);
  });

  it("switches strings, methods, optional chains, regexes and blocks", () => {
    differential(`
      const label = (user) => {
        const name = user?.profile?.name?.trim() ?? "anon";
        if (!/^[a-z]+$/u.test(name)) { return "bad:" + name.toUpperCase(); }
        return name.startsWith("a") ? \`hi \${name}\` : [name].some((n) => n.endsWith("b")) ? "b" : "";
      };
      const result = [label({ profile: { name: " ann " } }), label(undefined), label({ profile: { name: "Bob" } }), label({ profile: { name: "rob" } })];
    `);
  });

  it("evaluates chained and typed array receivers once and preserves method binding", () => {
    differential(`
      let calls = 0;
      const text = { value: " hello ", read() { calls++; return this.value; } };
      const bytes = new Uint8Array([0, 1, 2]);
      const result = [(text.read() ?? "").trim().length, bytes.slice(1).length, Buffer.from(bytes).slice(2).length, calls];
    `);
  });

  it("reports every reached point to the cover hook", () => {
    const source = "const f = (a) => a * 2;\nconst result = [f(1), f(2)];";
    const mutants = generateMutants("x.js", source);
    expect(mutants.map((mutant) => mutant.id)).toEqual([1, 2]);
    const reached: Array<[number, number]> = [];
    scope[COVER_GLOBAL] = (lo: number, hi: number) => reached.push([lo, hi]);
    expect(evaluate(instrument(source, mutants).code)).toEqual([2, 4]);
    // The array literal once, the multiplication on each call.
    expect(reached).toEqual([[2, 2], [1, 1], [1, 1]]);
  });

  it("keeps directives first and lines in place", () => {
    const source = '"use strict";\nconst a = 1 + 2;\nexport const b = a - 1;\n';
    const { code } = instrument(source, generateMutants("x.ts", source));
    expect(code.startsWith('"use strict";')).toBe(true);
    expect(code.split("\n")[2]).toContain("export const b =");
  });

  it("counts module evaluation so static points can be told apart", () => {
    const source = "const result = 1 + 1;";
    const { code } = instrument(source, generateMutants("x.js", source));
    let loading: unknown;
    scope[COVER_GLOBAL] = () => (loading = scope[LOADING_GLOBAL]);
    new Function(code)();
    expect(loading).toBe(1);
    expect(scope[LOADING_GLOBAL]).toBe(0);
  });
});
