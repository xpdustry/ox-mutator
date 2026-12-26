import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "pathe";

import { expect, it, onTestFinished } from "vitest";

import { cgroupMemory, defaultConcurrency } from "../src/concurrency.ts";

const GIB = 1024 ** 3;

it.each([
  [8, 64, 7],
  [8, 9.5, 4],
  [2, 9.5, 1],
  [8, 0.5, 1],
  [1, 64, 1],
])("with %i cores and %d GB free, runs %i worker(s)", (cores, free, workers) => {
  expect(defaultConcurrency(cores, free * GIB).workers).toBe(workers);
});

it("tells when memory is what limits it", () => {
  expect(defaultConcurrency(8, 9.5 * GIB).reason).toBe("9.5 GB of memory is free; --concurrency overrides");
  expect(defaultConcurrency(8, 64 * GIB).reason).toBe("8 cores");
});

it("counts the memory limit of any control group above the process, less what it uses but its cached files", () => {
  const root = mkdtempSync(join(tmpdir(), "oxm-cgroup-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const group = (path: string, files: Record<string, string>) => {
    mkdirSync(join(root, path), { recursive: true });
    for (const [name, content] of Object.entries(files)) writeFileSync(join(root, path, name), `${content}\n`);
  };
  group("agents", { "memory.max": `${12 * GIB}`, "memory.high": `${9 * GIB}`, "memory.current": `${4 * GIB}`, "memory.stat": `anon 1\ninactive_file ${1 * GIB}` });
  group("agents/session", { "memory.max": "max", "memory.high": "max", "memory.current": `${1 * GIB}` });
  expect(cgroupMemory(root, "1:net_cls:/\n0::/agents/session\n")).toBe(6 * GIB);
  expect(cgroupMemory(root, "0::/elsewhere\n")).toBe(Number.POSITIVE_INFINITY);
  expect(cgroupMemory(root, "")).toBe(Number.POSITIVE_INFINITY);
});
