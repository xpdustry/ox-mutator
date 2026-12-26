/** How far a run is: `done` of `total` in the step under way. */
export interface Progress {
  readonly step: string;
  readonly done: number;
  readonly total: number;
}

export interface ProgressStream {
  readonly isTTY?: boolean | undefined;
  readonly columns?: number | undefined;
  write(text: string): unknown;
}

const elapsed = (ms: number): string => {
  const seconds = Math.round(ms / 1000);
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, "0")}s`;
};

const CLEAR = "\r\u001B[2K";

/**
 * Shows progress on `stream`: one line that updates on a terminal, a new one every 30 s anywhere
 * else. It ticks without news too, so a slow test doesn't look like a hang.
 */
export const showProgress = (stream: ProgressStream) => {
  const live = stream.isTTY === true;
  const started = performance.now();
  let current: Progress | undefined;
  const line = ({ step, done, total }: Progress): string =>
    `ox-mutator: ${step} ${done}/${total} (${total === 0 ? 100 : Math.floor((done / total) * 100)}%), ${elapsed(performance.now() - started)}`;
  const draw = (): void => {
    if (current === undefined) return;
    // A line wider than the terminal would wrap, and only its last row would be cleared.
    if (live) stream.write(`${CLEAR}${line(current).slice(0, Math.max(1, (stream.columns || 80) - 1))}`);
    else stream.write(`${line(current)}\n`);
  };
  const timer = setInterval(draw, live ? 200 : 30_000);
  timer.unref();
  return {
    update: (progress: Progress): void => {
      current = progress;
    },
    /** Prints `message` on a line of its own. */
    log: (message: string): void => {
      stream.write(`${live && current !== undefined ? CLEAR : ""}ox-mutator: ${message}\n`);
    },
    stop: (): void => {
      clearInterval(timer);
      if (live && current !== undefined) stream.write(CLEAR);
      current = undefined;
    },
  };
};
