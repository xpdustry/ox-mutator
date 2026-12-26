import { isAbsolute, join } from "pathe";

import type { Plugin } from "vite";
import type { TestProject } from "vitest/node";

import { ACTIVATE_PREFIX, COPY_PARAM, FRESH_PARAM } from "./protocol.ts";

/** One run of one test file against one mutant. */
export interface Copy {
  readonly mutantId: number;
  /** Re-evaluate the local modules the copy imports, so static mutants apply. */
  readonly fresh: boolean;
  /** Per-test timeout in ms. */
  readonly timeout: number;
}

export interface PluginOptions {
  readonly root: string;
  readonly setupFile: string;
  /** Instrumented code, by absolute path of the mutated file. */
  readonly instrumented: ReadonlyMap<string, { readonly original: string; readonly code: string }>;
  /** Copies by index, as named in their `?oxm=` query. */
  readonly copies: ReadonlyArray<Copy>;
  /**
   * Local modules that (transitively) import a file with static mutants: a static copy gets fresh
   * instances of these only. Other modules, JSON and CSS among them, keep their plain ids, which
   * plugins match by extension.
   */
  readonly freshModules: ReadonlySet<string>;
  /** The longest any test may take, mutant or not. */
  readonly timeout: number;
  /** Keep the project's own `isolate`; otherwise files share warm workers. */
  readonly isolate: boolean;
  readonly onWarning: (message: string) => void;
}

const splitId = (id: string): { path: string; params: URLSearchParams } => {
  const at = id.indexOf("?");
  return at === -1
    ? { path: id, params: new URLSearchParams() }
    : { path: id.slice(0, at), params: new URLSearchParams(id.slice(at + 1)) };
};

const withParam = (id: string, key: string, value: string): string =>
  `${id}${id.includes("?") ? "&" : "?"}${key}=${value}`;

const isLocalModule = (id: string): boolean =>
  !id.startsWith("\0") && isAbsolute(id) && !id.includes("/node_modules/");

/**
 * The Vite plugin that serves instrumented sources and turns test file copies into mutant runs.
 */
export const oxMutatorPlugin = (options: PluginOptions): Plugin => {
  const setupPath = options.setupFile;
  /** Copy whose local modules are fresh, from an importer's query. */
  const freshCopy = (importer: string | undefined): string | undefined => {
    if (importer === undefined) return undefined;
    const { params } = splitId(importer);
    const fresh = params.get(FRESH_PARAM);
    if (fresh !== null) return fresh;
    const copy = params.get(COPY_PARAM);
    return copy !== null && options.copies[Number(copy)]?.fresh === true ? copy : undefined;
  };

  const plugin: Plugin & { configureVitest(context: { project: TestProject }): void } = {
    name: "ox-mutator",
    enforce: "pre",

    async resolveId(source, importer) {
      if (source.startsWith(ACTIVATE_PREFIX)) return `\0${source}`;
      if (importer !== undefined && splitId(importer).path === setupPath && source === "vitest") {
        // The setup file lives in ox-mutator's package: use the project's own Vitest.
        return this.resolve("vitest", join(options.root, "__ox-mutator__.js"), { skipSelf: true });
      }
      const copy = freshCopy(importer);
      if (copy === undefined) return null;
      const resolved = await this.resolve(source, importer, { skipSelf: true });
      if (resolved === null || resolved.external === true || !isLocalModule(resolved.id)) return resolved;
      if (!options.freshModules.has(splitId(resolved.id).path)) return resolved;
      if (splitId(resolved.id).params.has(FRESH_PARAM)) return resolved;
      return { ...resolved, id: withParam(resolved.id, FRESH_PARAM, copy) };
    },

    load(id) {
      if (!id.startsWith(`\0${ACTIVATE_PREFIX}`)) return null;
      const copy = options.copies[Number(id.slice(ACTIVATE_PREFIX.length + 1))];
      if (copy === undefined) throw new Error(`ox-mutator: unknown copy ${id}`);
      return `globalThis.__OXM_RUNTIME__.activate(${copy.mutantId}, ${copy.timeout});\n`;
    },

    transform(code, id) {
      const { path, params } = splitId(id);
      const instrumented = options.instrumented.get(path);
      if (instrumented !== undefined) {
        // A project may hold the plugin twice: once from the root config, once inline.
        if (code === instrumented.code) return null;
        if (code !== instrumented.original) {
          options.onWarning(`${path} changed before ox-mutator saw it; mutants may be misplaced`);
        }
        return { code: instrumented.code, map: null };
      }
      const copy = params.get(COPY_PARAM);
      if (copy === null || code.startsWith(`import "${ACTIVATE_PREFIX}`)) return null;
      // Same line, so stack traces keep their line numbers.
      return { code: `import "${ACTIVATE_PREFIX}${copy}";${code}`, map: null };
    },

    configureVitest({ project }) {
      project.config.testTimeout = options.timeout;
      project.config.fsModuleCache = false;
      // A worker stuck in a sync loop can only be killed as a process.
      if (project.config.pool === "threads") project.config.pool = "forks";
      if (project.config.pool === "vmThreads") project.config.pool = "vmForks";
      if (!options.isolate) project.config.isolate = false;
    },
  };
  return plugin;
};
