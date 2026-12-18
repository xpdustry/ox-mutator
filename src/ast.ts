import { visitorKeys, type Node } from "oxc-parser";

/** TypeScript nodes that wrap a runtime expression: only their `expression` is walked. */
const TS_EXPRESSION_WRAPPERS = new Set<string>([
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "TSTypeAssertion",
  "TSInstantiationExpression",
]);

/** Keys that never hold runtime code worth mutating. */
const SKIPPED_KEYS = new Set<string>(["decorators", "typeAnnotation", "typeArguments", "typeParameters", "returnType"]);

export interface Visit {
  readonly node: Node;
  readonly parent: Node | undefined;
  readonly key: string | undefined;
  readonly ancestors: ReadonlyArray<Node>;
}

const isNode = (value: unknown): value is Node =>
  typeof value === "object" && value !== null && typeof (value as { type?: unknown }).type === "string";

/**
 * Walks every runtime node of `program` depth-first, parents before children. Type-only syntax
 * (annotations, interfaces, enums, `declare`d code) is skipped: changing it changes no behavior,
 * and an enum's members must stay constant.
 */
export const walk = (program: Node, visit: (entry: Visit) => boolean | void): void => {
  const ancestors: Node[] = [];
  const enter = (node: Node, parent: Node | undefined, key: string | undefined): void => {
    if (node.type.startsWith("TS") && !TS_EXPRESSION_WRAPPERS.has(node.type)) return;
    if ("declare" in node && node.declare === true) return;
    // A visitor returning `false` skips the node's children.
    if (visit({ node, parent, key, ancestors }) === false) return;
    ancestors.push(node);
    const keys = TS_EXPRESSION_WRAPPERS.has(node.type) ? ["expression"] : (visitorKeys[node.type] ?? []);
    for (const childKey of keys) {
      if (SKIPPED_KEYS.has(childKey)) continue;
      const child = (node as unknown as Record<string, unknown>)[childKey];
      if (Array.isArray(child)) {
        for (const item of child) if (isNode(item)) enter(item, node, childKey);
      } else if (isNode(child)) {
        enter(child, node, childKey);
      }
    }
    ancestors.pop();
  };
  enter(program, undefined, undefined);
};

/** Offsets of each line's first character, for turning offsets into 1-based lines and columns. */
export class LineIndex {
  readonly #starts: number[] = [0];

  constructor(source: string) {
    for (let index = 0; index < source.length; index++) {
      if (source.charCodeAt(index) === 10) this.#starts.push(index + 1);
    }
  }

  /** The 1-based line and 1-based column of `offset`. */
  position(offset: number): { line: number; column: number } {
    let low = 0;
    let high = this.#starts.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if ((this.#starts[middle] ?? 0) <= offset) low = middle;
      else high = middle - 1;
    }
    return { line: low + 1, column: offset - (this.#starts[low] ?? 0) + 1 };
  }
}

/** Finds `operator` between two operands, skipping whitespace, comments and parentheses. */
export const findOperator = (source: string, from: number, to: number, operator: string): number => {
  let index = from;
  while (index < to) {
    const char = source[index];
    if (char === "/" && source[index + 1] === "/") {
      const end = source.indexOf("\n", index);
      index = end === -1 ? to : end + 1;
    } else if (char === "/" && source[index + 1] === "*") {
      const end = source.indexOf("*/", index + 2);
      index = end === -1 ? to : end + 2;
    } else if (source.startsWith(operator, index)) {
      return index;
    } else {
      index++;
    }
  }
  return -1;
};
