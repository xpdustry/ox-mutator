import { describe, expect, it } from "vitest";

import { generateMutants, ParseError } from "../src/generate.ts";
import { regexMutations } from "../src/mutators/regex.ts";

const mutants = (source: string, file = "x.ts") =>
  generateMutants(file, source).map((mutant) => [mutant.mutator, mutant.original, mutant.replacement] as const);

const replacements = (source: string, mutator: string) =>
  mutants(source)
    .filter(([name]) => name === mutator)
    .map(([, original, replacement]) => `${original} -> ${replacement}`);

describe("operators", () => {
  it("swaps arithmetic, but leaves string concatenation alone", () => {
    expect(replacements("f(a + b, a - b, a * b, a / b, a % b, 'x' + a);", "ArithmeticOperator")).toEqual([
      "a + b -> a - b",
      "a - b -> a + b",
      "a * b -> a / b",
      "a / b -> a * b",
      "a % b -> a * b",
    ]);
  });

  it("moves comparison boundaries and flips equality", () => {
    expect(replacements("f(a < b, a >= b, a === b, a != b);", "EqualityOperator")).toEqual([
      "a < b -> a <= b",
      "a < b -> a >= b",
      "a >= b -> a > b",
      "a >= b -> a < b",
      "a === b -> a !== b",
      "a != b -> a == b",
    ]);
  });

  it("finds the operator past parentheses and comments", () => {
    expect(replacements("f((a) /* - */ - (b));", "ArithmeticOperator")).toEqual(["(a) /* - */ - (b) -> (a) /* - */ + (b)"]);
  });

  it("swaps logical and compound assignment operators", () => {
    expect(replacements("f(a && b, a || b, a ?? b, x.y ?? (z || w));", "LogicalOperator")).toEqual([
      "a && b -> a || b",
      "a || b -> a && b",
      // The default never applies: `a ?? b` becomes `a`, which type-checks where `a && b` wouldn't.
      "a ?? b -> a",
      "x.y ?? (z || w) -> x.y",
      "z || w -> z && w",
    ]);
    expect(replacements("n += 1; n -= 1; s += 'x'; o ??= d;", "AssignmentOperator")).toEqual([
      "n += 1 -> n -= 1",
      "n -= 1 -> n += 1",
      "o ??= d -> o &&= d",
    ]);
  });

  it("mutates unary and update operators", () => {
    expect(replacements("f(!a, -b, +c, typeof d);", "UnaryOperator")).toEqual(["!a -> a", "-b -> +b", "+c -> -c"]);
    expect(replacements("i++; --j;", "UpdateOperator")).toEqual(["i++ -> i--", "--j -> ++j"]);
  });
});

describe("control flow", () => {
  it("forces branch conditions, loops only to false", () => {
    expect(replacements("if (a) x(); while (b) y(); for (;c;) z(); const t = d ? 1 : 2; if (true) w();", "ConditionalExpression")).toEqual([
      "a -> true",
      "a -> false",
      "b -> false",
      "c -> false",
      "d -> true",
      "d -> false",
    ]);
  });

  it("empties non-empty blocks but not empty ones, directives or super-calling constructors", () => {
    const source = `
      function f() { work(); }
      function g() {}
      function h() { "use strict"; work(); }
      class A extends B { constructor() { super(); } }
      try { a(); } catch { b(); }
    `;
    expect(replacements(source, "BlockStatement")).toEqual([
      "{ work(); } -> {}",
      "{ a(); } -> {}",
      "{ b(); } -> {}",
    ]);
  });

  it("flips boolean literals", () => {
    expect(replacements("f(true, false);", "BooleanLiteral")).toEqual(["true -> false", "false -> true"]);
  });
});

describe("literals", () => {
  it("empties strings that are data, not syntax", () => {
    const source = `
      "use strict";
      import x from "./x.ts";
      export { y } from "./y.ts";
      const o = { key: "value", "quoted": 1, [k]: "computed" };
      const r = require("z");
      const e = "";
      const t = \`a\${b}\`;
      const tagged = tag\`raw\`;
    `;
    expect(replacements(source, "StringLiteral")).toEqual([
      `"value" -> ""`,
      `"computed" -> ""`,
      `"" -> "ox-mutator"`,
      "`a${b}` -> ``",
    ]);
  });

  it("empties array literals and constructor calls", () => {
    expect(replacements("f([1, 2], [], new Array(3), Array(1, 2));", "ArrayDeclaration")).toEqual([
      "[1, 2] -> []",
      "new Array(3) -> new Array()",
      "Array(1, 2) -> Array()",
    ]);
  });

  it("mutates regular expressions into valid ones only", () => {
    expect(regexMutations("^[a-z]+$", "u")).toEqual(["[a-z]+$", "^[^a-z]+$", "^[a-z]$", "^[a-z]+"]);
    expect(regexMutations("\\d{2,3}(?=x)", "")).toEqual(["\\D{2,3}(?=x)", "\\d(?=x)", "\\d{2,3}(?!x)"]);
    expect(regexMutations("[^/?#]", "")).toEqual(["[/?#]"]);
    expect(regexMutations("\\p{L}+", "u")).toEqual(["\\p{L}"]);
  });
});

describe("calls", () => {
  it("drops receiver-preserving calls: x.trim() becomes x, never x()", () => {
    expect(replacements("f(x.trim(), name.toLowerCase(), s.toUpperCase(), xs.filter(p), xs.slice(1));", "MethodExpression")).toEqual([
      "x.trim() -> x",
      "name.toLowerCase() -> name",
      "s.toUpperCase() -> s",
      "xs.filter(p) -> xs",
      "xs.slice(1) -> xs",
    ]);
  });

  it("swaps paired methods", () => {
    expect(replacements("f(s.startsWith(a), s.endsWith(a), xs.some(p), xs.every(p), Math.min(a, b), m.min(a));", "MethodExpression")).toEqual([
      "s.startsWith(a) -> s.endsWith(a)",
      "s.endsWith(a) -> s.startsWith(a)",
      "xs.some(p) -> xs.every(p)",
      "xs.every(p) -> xs.some(p)",
      "Math.min(a, b) -> Math.max(a, b)",
    ]);
  });

  it("leaves namespace functions and links inside optional chains alone", () => {
    const source = `import * as Arr from "effect/Array"; f(Arr.sort(xs, o), Arr.filter(xs, p), a?.b.trim().length, a?.b.trim());`;
    expect(replacements(source, "MethodExpression")).toEqual(["a?.b.trim() -> a?.b"]);
  });

  it("never swaps inherited Object properties into source code", () => {
    expect(replacements("f(n.toString(16), obj.hasOwnProperty(key), x.valueOf(), x.constructor(), x.__proto__());", "MethodExpression")).toEqual([]);
  });

  it("recognizes named Effect modules even under aliases", () => {
    const source = `
      import { Option as O, Effect, Array as Arr, Schema, Stream, String as Str } from "effect";
      f(O.some(x), Effect.filter(p), Arr.filter(xs, p), Schema.filter(p), Stream.filter(p), Str.startsWith("x"));
      xs.filter(p);
    `;
    expect(replacements(source, "MethodExpression")).toEqual(["xs.filter(p) -> xs"]);
  });

  it("keeps receiver grouping and leaves calls used as constructors, callees or tags alone", () => {
    expect(replacements("f((a ?? b).trim().length, (a, b).slice(1), new (x.trim())(), obj.fn.trim()(), obj.fn.trim()``);", "MethodExpression")).toEqual([
      "(a ?? b).trim() -> (a ?? b)",
      "(a, b).slice(1) -> (a, b)",
    ]);
  });

  it("turns each optional link into a plain one", () => {
    expect(replacements("f(a?.b?.c, g?.(), m?.[k]);", "OptionalChaining")).toEqual([
      "a?.b?.c -> a?.b.c",
      "a?.b?.c -> a.b?.c",
      "g?.() -> g()",
      "m?.[k] -> m[k]",
    ]);
    expect(replacements("(a?.b)(); delete a?.b;", "OptionalChaining")).toEqual([]);
  });
});

describe("generateMutants", () => {
  it("skips type-only syntax and enums", () => {
    const source = `
      type T = "a" | "b";
      interface I { x: "y" }
      enum E { A = "a" }
      declare const d: string;
      const v = ("x" as const) satisfies string;
      function f(a: string = "dflt"): "r" { return a as "r"; }
    `;
    expect(mutants(source).map(([, original, replacement]) => `${original} -> ${replacement}`)).toEqual([
      `"x" -> ""`,
      `"dflt" -> ""`,
      "{ return a as \"r\"; } -> {}",
    ]);
  });

  it("parses TSX and JSX", () => {
    const source = `export const C = ({ on }: { on: boolean }) => <div title="t">{on ? "yes" : ""}</div>;`;
    expect(mutants(source, "c.tsx").map(([name]) => name)).toEqual(["ConditionalExpression", "ConditionalExpression", "StringLiteral", "StringLiteral"]);
  });

  it("keeps only mutants touching the given lines", () => {
    const source = "f(a + b);\nf(c - d);\nf(e * g);\n";
    const kept = generateMutants("x.ts", source, { lines: [{ start: 2, end: 2 }] });
    expect(kept.map((mutant) => [mutant.id, mutant.line, mutant.original])).toEqual([[1, 2, "c - d"]]);
  });

  it("honors disable comments", () => {
    const source = [
      "f(a + b);",
      "// ox-mutator-disable-next-line",
      "f(c - d);",
      "f(e * g, !h); // ox-mutator-disable-line ArithmeticOperator",
      "/* ox-mutator-disable */",
      "f(i / j);",
    ].join("\n");
    expect(mutants(source).map(([, original, replacement]) => `${original} -> ${replacement}`)).toEqual(["a + b -> a - b", "!h -> h"]);
  });

  it("reports positions and numbers mutants from firstId", () => {
    const [first] = generateMutants("x.ts", "const s = 'é';\nf(a + b);", { firstId: 7 });
    expect(first).toMatchObject({ id: 7, line: 1, column: 11, endLine: 1, endColumn: 14 });
  });

  it("refuses files that do not parse", () => {
    expect(() => generateMutants("x.ts", "const = ;")).toThrow(ParseError);
  });
});
