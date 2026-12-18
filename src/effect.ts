import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

import type { Node, Program } from "oxc-parser";

/**
 * What a file imports from Effect, by local name, so mutators recognize `Effect.fail`, `E.fail`
 * (`import * as E from "effect/Effect"`) and `Effect.fail` (`import { Effect } from "effect"`)
 * alike, without hardcoding a project's names.
 */
export interface EffectBindings {
  /** Local name → Effect module: `Effect`, `Option`, `Either`, `Exit`, `Result`, `Console`, … */
  readonly modules: ReadonlyMap<string, string>;
  /** Local names of the `pipe` function. */
  readonly pipes: ReadonlySet<string>;
}

/** The exports of the target's installed Effect modules, so no mutant names a missing one. */
export type EffectApi = ReadonlyMap<string, ReadonlySet<string>>;

const EFFECT_PACKAGE = /^effect(?:\/([A-Z]\w*))?$/u;

const nameOf = (node: Node): string | undefined =>
  node.type === "Identifier" ? node.name : node.type === "Literal" && typeof node.value === "string" ? node.value : undefined;

export const effectBindings = (program: Program): EffectBindings => {
  const modules = new Map<string, string>();
  const pipes = new Set<string>();
  for (const statement of program.body) {
    if (statement.type !== "ImportDeclaration" || statement.importKind === "type") continue;
    const match = EFFECT_PACKAGE.exec(statement.source.value);
    if (match === null) continue;
    const module = match[1];
    for (const specifier of statement.specifiers) {
      if (specifier.type === "ImportNamespaceSpecifier" && module !== undefined) {
        modules.set(specifier.local.name, module);
      } else if (specifier.type === "ImportSpecifier" && specifier.importKind !== "type") {
        const imported = nameOf(specifier.imported);
        if (imported === "pipe" && (module === undefined || module === "Function")) pipes.add(specifier.local.name);
        else if (module === undefined && imported !== undefined && /^[A-Z]/u.test(imported)) modules.set(specifier.local.name, imported);
      }
    }
  }
  return { modules, pipes };
};

export const NO_BINDINGS: EffectBindings = { modules: new Map(), pipes: new Set() };

const API_MODULES = ["Effect", "Option", "Either", "Exit", "Result"] as const;

/** Reads the exports of the target's own `effect`, or `undefined` when it has none. */
export const loadEffectApi = async (root: string): Promise<EffectApi | undefined> => {
  const require = createRequire(`${root}/package.json`);
  const api = new Map<string, ReadonlySet<string>>();
  for (const module of API_MODULES) {
    try {
      const exports = (await import(pathToFileURL(require.resolve(`effect/${module}`)).href)) as Record<string, unknown>;
      api.set(module, new Set(Object.keys(exports)));
    } catch {
      // Not in this Effect version (Either left in 4, Result arrived in 4), or no Effect at all.
    }
  }
  return api.size === 0 ? undefined : api;
};

/** Whether `module.name` exists, or may: without a known API, everything may. */
export const hasExport = (api: EffectApi | undefined, module: string, name: string): boolean =>
  api === undefined || (api.get(module)?.has(name) ?? false);
