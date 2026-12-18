import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "pathe";

import { parseSync } from "oxc-parser";
import picomatch from "picomatch";
import { glob } from "tinyglobby";

import type { LineRange } from "./generate.ts";

export const SOURCE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"] as const;

const IGNORED_DIRECTORIES = ["**/node_modules/**", "**/dist/**", "**/.git/**", "**/coverage/**"];
const TEST_FILE = /\.(test|spec)\.[cm]?[jt]sx?$/u;
const DECLARATION = /\.d\.[cm]?ts$/u;

export const isTestFile = (path: string): boolean => TEST_FILE.test(path) || /(^|\/)__tests__\//u.test(path);

const isMutable = (path: string): boolean =>
  (SOURCE_EXTENSIONS as ReadonlyArray<string>).includes(extname(path)) && !isTestFile(path) && !DECLARATION.test(path);

/** A `--mutate` entry: a file or glob, optionally with `:line` or `:start-end`. */
export interface MutateSpec {
  readonly pattern: string;
  readonly lines: LineRange | undefined;
}

const RANGE_SUFFIX = /:(\d+)(?:-(\d+))?$/u;

export const parseMutateSpec = (entry: string): MutateSpec => {
  const match = RANGE_SUFFIX.exec(entry);
  if (match === null) return { pattern: entry, lines: undefined };
  const start = Number(match[1]);
  const end = match[2] === undefined ? start : Number(match[2]);
  if (end < start) throw new Error(`--mutate ${entry}: the range ends before it starts`);
  return { pattern: entry.slice(0, match.index), lines: { start, end } };
};

/** The files to mutate, by absolute path, with the lines to keep (`"all"` for every line). */
export type Selection = Map<string, LineRange[] | "all">;

const addLines = (selection: Selection, file: string, lines: LineRange[] | "all"): void => {
  const known = selection.get(file);
  if (known === "all" || lines === "all") selection.set(file, "all");
  else selection.set(file, [...(known ?? []), ...lines]);
};

export const selectFiles = async (cwd: string, entries: ReadonlyArray<string>): Promise<Selection> => {
  const selection: Selection = new Map();
  for (const entry of entries) {
    const spec = parseMutateSpec(entry);
    const direct = resolve(cwd, spec.pattern);
    const files =
      existsSync(direct) && statSync(direct).isFile()
        ? [direct]
        : (await glob(spec.pattern, { cwd, absolute: true, ignore: IGNORED_DIRECTORIES })).filter(isMutable);
    if (files.length === 0) throw new Error(`--mutate ${entry}: no matching source files`);
    for (const file of files) addLines(selection, file, spec.lines === undefined ? "all" : [spec.lines]);
  }
  return selection;
};

/** Narrows `selection` to changed lines, or picks every changed source file under `cwd` if empty. */
export const intersectChanges = (
  cwd: string,
  selection: Selection | undefined,
  changes: ReadonlyMap<string, LineRange[] | "all">,
): Selection => {
  const narrowed: Selection = new Map();
  if (selection === undefined) {
    for (const [file, lines] of changes) {
      const inside = relative(cwd, file);
      if (!inside.startsWith("..") && !isAbsolute(inside) && isMutable(file) && existsSync(file)) narrowed.set(file, lines);
    }
    return narrowed;
  }
  for (const [file, lines] of selection) {
    const changed = changes.get(file);
    if (changed === undefined) continue;
    if (lines === "all") narrowed.set(file, changed);
    else if (changed === "all") narrowed.set(file, lines);
    else {
      const overlap = lines.flatMap((range) =>
        changed
          .filter((other) => other.start <= range.end && range.start <= other.end)
          .map((other) => ({ start: Math.max(range.start, other.start), end: Math.min(range.end, other.end) })),
      );
      if (overlap.length > 0) narrowed.set(file, overlap);
    }
  }
  return narrowed;
};

/** Resolves `--testFiles` entries (files or globs) to absolute paths. */
export const resolveTestFiles = async (cwd: string, entries: ReadonlyArray<string>): Promise<string[]> => {
  const files = new Set<string>();
  for (const entry of entries) {
    const direct = resolve(cwd, entry);
    if (existsSync(direct) && statSync(direct).isFile()) {
      files.add(direct);
      continue;
    }
    const matched = await glob(entry, { cwd, absolute: true, ignore: IGNORED_DIRECTORIES });
    if (matched.length === 0) throw new Error(`--testFiles ${entry}: no matching files`);
    for (const file of matched) files.add(file);
  }
  return [...files];
};

const stem = (file: string): string => basename(file).replace(/\.[cm]?[jt]sx?$/u, "");

/** Relative imports of `file`, resolved to absolute paths without checking that they exist. */
const relativeImports = (file: string): string[] => {
  let source: string;
  let parsed;
  try {
    source = readFileSync(file, "utf8");
    parsed = parseSync(file, source);
  } catch {
    return [];
  }
  const specifiers = [
    ...parsed.module.staticImports.map((entry) => entry.moduleRequest.value),
    ...parsed.module.staticExports.flatMap((entry) => entry.entries.map((item) => item.moduleRequest?.value)),
    ...parsed.module.dynamicImports.map(
      (entry) => /^["'`](.*)["'`]$/u.exec(source.slice(entry.moduleRequest.start, entry.moduleRequest.end))?.[1],
    ),
  ];
  return specifiers
    .filter((specifier): specifier is string => specifier !== undefined && specifier.startsWith("."))
    .map((specifier) => resolve(dirname(file), specifier));
};

const importsFile = (testFile: string, target: string): boolean => {
  const bare = target.replace(/\.[cm]?[jt]sx?$/u, "");
  return relativeImports(testFile).some((path) => {
    const clean = path.replace(/\?.*$/u, "");
    if (clean === target || clean === bare) return true;
    // `./x.js` may point at `x.ts`, `./dir` at `dir/index.ts`.
    return clean.replace(/\.[cm]?[jt]sx?$/u, "") === bare || join(clean, "index") === bare;
  });
};

/**
 * Tests for `files` when none are named: co-located `X.test.*` / `X.spec.*` (also under
 * `__tests__/`), else the test files under `searchRoot` that import a file directly.
 */
export const discoverTestFiles = async (searchRoot: string, files: ReadonlyArray<string>): Promise<string[]> => {
  const found = new Set<string>();
  let candidates: string[] | undefined;
  for (const file of files) {
    const directory = dirname(file);
    const name = stem(file);
    const colocated = [directory, join(directory, "__tests__")].flatMap((folder) =>
      ["test", "spec"].flatMap((kind) => SOURCE_EXTENSIONS.map((extension) => join(folder, `${name}.${kind}${extension}`))),
    );
    const local = colocated.filter((path) => existsSync(path));
    if (local.length > 0) {
      for (const path of local) found.add(path);
      continue;
    }
    candidates ??= (await glob(["**/*.{test,spec}.{ts,tsx,mts,cts,js,jsx,mjs,cjs}", "**/__tests__/**/*.{ts,tsx,js,jsx}"], {
      cwd: searchRoot,
      absolute: true,
      ignore: IGNORED_DIRECTORIES,
    })).filter((path) => !picomatch.isMatch(relative(searchRoot, path), "**/fixtures/**"));
    for (const candidate of candidates) if (importsFile(candidate, file)) found.add(candidate);
  }
  return [...found].sort();
};

const CONFIG_NAMES = ["vitest.config", "vite.config"].flatMap((name) =>
  [".ts", ".mts", ".cts", ".js", ".mjs", ".cjs"].map((extension) => `${name}${extension}`),
);

/** The nearest Vitest (or Vite) config at or above `cwd`, stopping at the repository root. */
export const findConfig = (cwd: string): string | undefined => {
  for (let directory = cwd; ; directory = dirname(directory)) {
    for (const name of CONFIG_NAMES) {
      const path = join(directory, name);
      if (existsSync(path)) return path;
    }
    if (existsSync(join(directory, ".git")) || dirname(directory) === directory) return undefined;
  }
};
