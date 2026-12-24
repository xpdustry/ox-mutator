/**
 * Setup file ox-mutator adds to every project. It runs in the worker before each test file:
 * baseline files record which mutation points each test reaches, copies activate one mutant
 * (through their first import) and stop at their first failing test.
 */
import { afterEach, beforeAll, beforeEach, vi } from "vitest";

import { ACTIVE_GLOBAL, COVER_GLOBAL, LOADING_GLOBAL } from "../instrument.ts";
import { META_KEY, RUNTIME_GLOBAL, TIMEOUT_MESSAGE, type CoverageMeta, type FileCoverageMeta, type WorkerRuntime } from "./protocol.ts";

type Phase = "collect" | "hooks" | "test";

const scope = globalThis as unknown as Record<string, unknown>;

let phase: Phase = "collect";
let active = 0;
let failed = false;
let timeout = Number.POSITIVE_INFINITY;
let deadline = Number.POSITIVE_INFINITY;
let expired = false;
let ticks = 0;
const testHits = new Map<number, number>();
const staticHits = new Map<number, number>();
const hookHits = new Map<number, number>();

const record = (lo: number, hi: number): void => {
  const loading = (scope[LOADING_GLOBAL] as number | undefined) ?? 0;
  const hits = loading > 0 || phase === "collect" ? staticHits : phase === "test" ? testHits : hookHits;
  if (!hits.has(lo)) hits.set(lo, hi);
};

/** In mutant runs every point checks the clock now and then, so even a sync infinite loop ends. */
const guard = (): void => {
  if (expired) throw new Error(TIMEOUT_MESSAGE);
  if ((++ticks & 1023) !== 0) return;
  if (performance.now() > deadline) {
    expired = true;
    throw new Error(TIMEOUT_MESSAGE);
  }
};

const refresh = (): void => {
  deadline = performance.now() + timeout;
};

const flat = (hits: ReadonlyMap<number, number>): number[] => [...hits].flat();

scope[LOADING_GLOBAL] = 0;
scope[ACTIVE_GLOBAL] = 0;
scope[COVER_GLOBAL] = record;
scope[RUNTIME_GLOBAL] = {
  activate(id, limit) {
    active = id;
    timeout = limit;
    // Runs while the test file is imported, before it defines its tests: they get this timeout.
    vi.setConfig({ testTimeout: limit });
    expired = false;
    refresh();
    scope[ACTIVE_GLOBAL] = id;
    scope[COVER_GLOBAL] = guard;
  },
} satisfies WorkerRuntime;

beforeAll(({}, suite) => {
  phase = "hooks";
  refresh();
  return () => {
    if (active === 0) {
      const meta: FileCoverageMeta = { s: flat(staticHits), h: flat(hookHits) };
      (suite.meta as Record<string, unknown>)[META_KEY] = meta;
    }
  };
});

beforeEach((context) => {
  if (active !== 0 && failed) {
    context.skip();
    return;
  }
  phase = "test";
  refresh();
  testHits.clear();
  if (active !== 0) context.onTestFailed(() => void (failed = true));
});

afterEach((context) => {
  if (active === 0) {
    const meta: CoverageMeta = {
      name: context.task.fullTestName,
      t: flat(testHits),
    };
    (context.task.meta as Record<string, unknown>)[META_KEY] = meta;
  }
  phase = "hooks";
  refresh();
});
