import { readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { dirname, join } from "pathe";

const GIB = 1024 ** 3;
/** What stays free for the main process, which serves every module, and the system. */
const RESERVED = 1 * GIB;
/** What a warm worker may grow to: it keeps the modules of every test file it ran. */
const PER_WORKER = 2 * GIB;

const read = (file: string): string => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
};

/**
 * What the Linux control groups of this process leave it, `Infinity` without a limit. A container
 * or a systemd slice may set one on any group above, which Node and Bun don't look at, and going
 * over it may kill every process in the group at once, ox-mutator and its report included.
 */
export const cgroupMemory = (root = "/sys/fs/cgroup", self = read("/proc/self/cgroup")): number => {
  const path = /^0::(\/.*)$/mu.exec(self)?.[1];
  let free = Number.POSITIVE_INFINITY;
  if (path === undefined) return free;
  for (let group = join(root, path); group.startsWith(root); group = dirname(group)) {
    // `max` reads as NaN, no limit.
    const limits = ["memory.max", "memory.high"].map((file) => Number.parseInt(read(join(group, file)), 10)).filter((limit) => !Number.isNaN(limit));
    if (limits.length === 0) continue;
    // The kernel takes back cached files before it runs out.
    const cached = Number(/^inactive_file (\d+)$/mu.exec(read(join(group, "memory.stat")))?.[1] ?? 0);
    free = Math.min(free, Math.max(0, Math.min(...limits) - (Number(read(join(group, "memory.current"))) - cached)));
  }
  return free;
};

/** As many workers as cores, less one, that `available` bytes of memory can hold. */
export const defaultConcurrency = (
  cores = availableParallelism(),
  available = Math.min(process.availableMemory(), cgroupMemory()),
): { workers: number; reason: string } => {
  const byCores = Math.max(1, cores - 1);
  const byMemory = Math.max(1, Math.floor((available - RESERVED) / PER_WORKER));
  return byMemory < byCores
    ? { workers: byMemory, reason: `${(available / GIB).toFixed(1)} GB of memory is free; --concurrency overrides` }
    : { workers: byCores, reason: `${cores} cores` };
};
