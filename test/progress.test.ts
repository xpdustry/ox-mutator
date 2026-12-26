import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { showProgress } from "../src/progress.ts";

beforeEach(() => void vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "performance"] }));
afterEach(() => void vi.useRealTimers());

const shown = (terminal: { isTTY?: boolean; columns?: number }) => {
  const written: string[] = [];
  return { written, progress: showProgress({ ...terminal, write: (text) => written.push(text) }) };
};

it("prints a line every 30 seconds without a terminal, even when nothing finishes", () => {
  const { written, progress } = shown({});
  progress.update({ step: "test files with mutants", done: 5, total: 20 });
  vi.advanceTimersByTime(29_000);
  expect(written).toEqual([]);
  vi.advanceTimersByTime(61_000);
  progress.stop();
  vi.advanceTimersByTime(60_000);
  expect(written).toEqual([
    "ox-mutator: test files with mutants 5/20 (25%), 30s\n",
    "ox-mutator: test files with mutants 5/20 (25%), 1m00s\n",
    "ox-mutator: test files with mutants 5/20 (25%), 1m30s\n",
  ]);
});

it("updates one line on a terminal, no wider than it, and clears it for messages and at the end", () => {
  const { written, progress } = shown({ isTTY: true, columns: 30 });
  progress.update({ step: "test files with mutants", done: 5, total: 20 });
  vi.advanceTimersByTime(200);
  progress.log("a message");
  progress.stop();
  expect(written).toEqual(["\r\u001B[2Kox-mutator: test files with m", "\r\u001B[2Kox-mutator: a message\n", "\r\u001B[2K"]);
});
