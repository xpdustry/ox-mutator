import { isAbsolute, relative } from "pathe";

import picomatch from "picomatch";

/**
 * The inline projects that may hold one of `testFiles`: each project costs a Vite server, and a
 * repository's DOM or CSS projects rarely run the tests a mutant needs. A project is only left out
 * when its own `include` and `exclude` globs rule every test file out; one that names another
 * root, inherits its globs, or isn't inline stays. All of them stay when none match, so Vitest
 * still reports the test files no project holds.
 */
export const projectsFor =
  (root: string, testFiles: ReadonlyArray<string>) =>
  (projects: unknown): unknown => {
    if (!Array.isArray(projects) || projects.length <= 1) return projects;
    const files = testFiles.map((file) => isAbsolute(file) ? relative(root, file) : file);
    const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every((entry) => typeof entry === "string");
    const kept = projects.filter((project: unknown) => {
      if (project === null || typeof project !== "object") return true;
      const { root: projectRoot, test } = project as { root?: unknown; test?: { root?: unknown; dir?: unknown; include?: unknown; exclude?: unknown } };
      if (projectRoot !== undefined || test?.root !== undefined || test?.dir !== undefined || !strings(test?.include)) return true;
      const included = picomatch(test.include, { dot: true });
      const excluded = strings(test.exclude) && test.exclude.length > 0 ? picomatch(test.exclude, { dot: true }) : () => false;
      return files.some((file) => included(file) && !excluded(file));
    });
    return kept.length > 0 ? kept : projects;
  };
