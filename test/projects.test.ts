import { describe, expect, it } from "vitest";

import { projectsFor } from "../src/vitest/projects.ts";

const keep = projectsFor("/repo", ["/repo/app/week.test.ts"]);
const project = (name: string, test: Record<string, unknown>, rest: Record<string, unknown> = {}) => ({ extends: true, ...rest, test: { name, ...test } });
const names = (projects: unknown) => (projects as ReadonlyArray<{ test?: { name?: string } } | string>).map((entry) => (typeof entry === "string" ? entry : entry.test?.name));

describe("projectsFor", () => {
  it("leaves out projects whose globs hold none of the test files", () => {
    const projects = [
      project("unit", { include: ["app/**/*.test.ts"], exclude: ["app/**/*.css.test.ts"] }),
      project("styles", { include: ["app/**/*.css.test.ts"] }),
      project("routes", { include: ["app/**/*.test.tsx"] }),
    ];
    expect(names(keep(projects))).toEqual(["unit"]);
  });

  it("honors a project's exclude", () => {
    const projects = [project("unit", { include: ["app/**/*.test.ts"], exclude: ["app/week.test.ts"] }), project("all", { include: ["**/*.test.ts"] })];
    expect(names(keep(projects))).toEqual(["all"]);
  });

  it("keeps what it can't judge: paths, inherited globs, other roots and folders", () => {
    const projects = [
      "packages/*",
      project("inherits", {}),
      project("rooted", { include: ["nothing/**"] }, { root: "packages/a" }),
      project("in-dir", { include: ["nothing/**"], dir: "packages" }),
      project("other", { include: ["nothing/**"] }),
    ];
    expect(names(keep(projects))).toEqual(["packages/*", "inherits", "rooted", "in-dir"]);
  });

  it("keeps every project when none holds a test file, so Vitest reports it", () => {
    const projects = [project("a", { include: ["a/**"] }), project("b", { include: ["b/**"] })];
    expect(keep(projects)).toBe(projects);
    expect(keep(undefined)).toBeUndefined();
  });
});
