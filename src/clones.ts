import { basename, extname } from "pathe";

import { parseSync } from "oxc-parser";

import type { Mutant } from "./generate.ts";

/**
 * Sibling clones let one checker run judge every survivor of a file: `Foo.ts` gets an unmutated
 * `Foo.__oxm_0__.ts` and a `Foo.__oxm_<id>__.ts` per survivor, so each clone resolves its imports
 * exactly like the original. A clone with errors the unmutated one doesn't have doesn't compile.
 *
 * Errors can also surface in importers. A type-only check module asserts that each clone exports
 * exactly the types the original does: when they're identical, no importer can see a difference.
 * Only the clones whose exports differ need a full check of their own.
 */

const CLONEABLE = new Set([".ts", ".tsx", ".mts", ".cts"]);
const TS_SPECIFIER = /^\.\.?\/.*\.[cm]?tsx?$/u;

/** `Foo.ts` -> `Foo.__oxm_<tag>__.ts`. */
export const cloneOf = (file: string, tag: number | "check" | "probe"): string => {
  const extension = extname(file);
  return `${file.slice(0, -extension.length)}.__oxm_${tag}__${extension}`;
};

/** A clone's path or messages, read as the original's. */
export const unclone = (text: string): string => text.replace(/\.__oxm_(?:\d+|check|probe)__/gu, "");

/** A module with a type error, never a syntax one: a checker that doesn't report it checked no types. */
export const PROBE = "export type __OxmProbe = __OxmMissing;\n";

export interface ClonePlan {
  /** Clone path -> its source: the unmutated clone (`0`) and one per mutant. */
  readonly clones: ReadonlyMap<string, string>;
  /** Clone path -> the mutant it holds, `0` for the unmutated one. */
  readonly ids: ReadonlyMap<string, number>;
  /** The check module, when the file exports anything. */
  readonly check: { readonly path: string; readonly source: string; readonly lines: ReadonlyMap<number, number> } | undefined;
}

interface Statement {
  readonly type: string;
  readonly source?: { readonly value: string } | null;
  readonly declaration?: { readonly type: string; readonly id?: { readonly name?: string } | null; readonly typeParameters?: unknown } | null;
  readonly specifiers?: ReadonlyArray<{ readonly local?: { readonly name?: string }; readonly exported?: { readonly name?: string } }>;
  readonly id?: { readonly name?: string } | null;
  readonly typeParameters?: unknown;
}

const isTypeDeclaration = (type: string | undefined): boolean => type === "TSTypeAliasDeclaration" || type === "TSInterfaceDeclaration";

const hasTypeQuery = (node: unknown): boolean => {
  if (node === null || typeof node !== "object") return false;
  if (Array.isArray(node)) return node.some(hasTypeQuery);
  if ((node as { type?: unknown }).type === "TSTypeQuery") return true;
  return Object.values(node).some((value) => typeof value === "object" && hasTypeQuery(value));
};

/**
 * How to batch `mutants` of `file`, or why it can't be: global scripts and declarations would
 * clash between clones, and a generic exported type can't be compared without its arguments.
 */
export const planClones = (file: string, source: string, mutants: ReadonlyArray<Mutant>): ClonePlan | string => {
  const extension = extname(file);
  if (!CLONEABLE.has(extension) || file.endsWith(`.d${extension}`)) return "not a TypeScript module";
  const parsed = parseSync(file, source);
  if (parsed.errors.some((error) => error.severity === "Error")) return "does not parse";
  const body = parsed.program.body as unknown as ReadonlyArray<Statement>;
  const self = basename(file, extension);
  let isModule = false;
  let tsSpecifiers = false;
  let hasExports = false;
  /** Local type declarations by name: whether each is generic. */
  const types = new Map<string, boolean>();
  const exportedTypes = new Set<string>();
  const exportedNames: string[] = [];
  for (const statement of body) {
    switch (statement.type) {
      case "ImportDeclaration": {
        isModule = true;
        const specifier = statement.source?.value ?? "";
        if (TS_SPECIFIER.test(specifier)) tsSpecifiers = true;
        if (/^\.\/[^/]+$/u.test(specifier) && specifier.slice(2).replace(/\.[cm]?[jt]sx?$/u, "") === self) return "imports itself";
        break;
      }
      case "ExportNamedDeclaration":
      case "ExportDefaultDeclaration":
      case "ExportAllDeclaration": {
        isModule = true;
        hasExports = true;
        const declaration = statement.declaration;
        if (declaration?.type === "TSModuleDeclaration" || declaration?.type === "TSGlobalDeclaration") return "declares a namespace or augments a module";
        if (isTypeDeclaration(declaration?.type) && declaration?.id?.name !== undefined) {
          types.set(declaration.id.name, declaration.typeParameters != null);
          exportedTypes.add(declaration.id.name);
        }
        if (statement.type === "ExportNamedDeclaration" && statement.source == null) {
          for (const specifier of statement.specifiers ?? []) {
            if (specifier.local?.name !== undefined) exportedNames.push(specifier.local.name);
          }
        }
        break;
      }
      case "TSModuleDeclaration":
      case "TSGlobalDeclaration":
        return "declares a namespace or augments a module";
      case "TSExportAssignment":
        return "uses export =";
      default:
        if (isTypeDeclaration(statement.type) && statement.id?.name !== undefined) types.set(statement.id.name, statement.typeParameters != null);
    }
  }
  if (!isModule) return "a script, not a module";
  for (const name of exportedNames) if (types.has(name)) exportedTypes.add(name);
  const generic = [...exportedTypes].some((name) => types.get(name) === true);
  if (generic && hasTypeQuery(parsed.program)) return "exports a generic type that may depend on values";

  const clones = new Map<string, string>();
  const ids = new Map<string, number>();
  clones.set(cloneOf(file, 0), source);
  ids.set(cloneOf(file, 0), 0);
  for (const mutant of mutants) {
    const path = cloneOf(file, mutant.id);
    clones.set(path, source.slice(0, mutant.start) + mutant.replacement + source.slice(mutant.end));
    ids.set(path, mutant.id);
  }
  if (!hasExports) return { clones, ids, check: undefined };

  // `.js` specifiers resolve to TypeScript sources under every module resolution but `classic`.
  const specifier = (path: string): string => {
    const name = basename(path);
    if (tsSpecifiers) return `./${name}`;
    const jsExtension = extension === ".mts" ? ".mjs" : extension === ".cts" ? ".cjs" : ".js";
    return `./${name.slice(0, -extension.length)}${jsExtension}`;
  };
  // Identical, not just assignable: the classic exact-equality test on types.
  const shape = (alias: string): string => `[typeof ${alias}${[...exportedTypes].map((name) => `, ${alias}.${name}`).join("")}]`;
  const lines = [
    "type __OxmSame<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;",
    "type __OxmExpect<T extends true> = T;",
    `import type * as __oxm from ${JSON.stringify(specifier(file))};`,
  ];
  const checkLines = new Map<number, number>();
  for (const id of [0, ...mutants.map((mutant) => mutant.id)]) {
    lines.push(`import type * as __oxm${id} from ${JSON.stringify(specifier(cloneOf(file, id)))};`);
    lines.push(`export type __OxmSame${id} = __OxmExpect<__OxmSame<${shape("__oxm")}, ${shape(`__oxm${id}`)}>>;`);
    checkLines.set(lines.length, id);
  }
  return { clones, ids, check: { path: cloneOf(file, "check"), source: `${lines.join("\n")}\n`, lines: checkLines } };
};
