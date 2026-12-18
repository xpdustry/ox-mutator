import { execFileSync } from "node:child_process";
import { resolve } from "pathe";

import type { LineRange } from "./generate.ts";

const UNTRACKED_NOISE = /(^|\/)(\.[^/]+|node_modules|dist|coverage)\//u;

const HUNK = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/u;

/**
 * Changed lines per file from `git diff --unified=0` output, by path relative to the repository
 * root. Added and modified lines count; a pure deletion marks the lines around it, where the code
 * that used to be there now runs. Deleted files are left out.
 */
export const parseDiff = (diff: string): Map<string, LineRange[]> => {
  const changed = new Map<string, LineRange[]>();
  let current: LineRange[] | undefined;
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      current = undefined;
    } else if (line.startsWith("+++ ")) {
      const target = line.slice(4).replace(/\t.*$/u, "");
      if (target === "/dev/null") {
        current = undefined;
      } else {
        const path = target.startsWith("b/") ? target.slice(2) : target;
        current = changed.get(path) ?? [];
        changed.set(path, current);
      }
    } else if (current !== undefined) {
      const hunk = HUNK.exec(line);
      if (hunk === null) continue;
      const start = Number(hunk[1]);
      const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
      current.push(count === 0 ? { start: Math.max(1, start), end: start + 1 } : { start, end: start + count - 1 });
    }
  }
  return changed;
};

const git = (cwd: string, args: ReadonlyArray<string>): string =>
  execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });

/**
 * Lines changed in the working tree since the merge-base of `ref` and HEAD, including untracked
 * files (wholly), by absolute path.
 */
export const changedSince = (cwd: string, ref: string): Map<string, LineRange[] | "all"> => {
  const top = git(cwd, ["rev-parse", "--show-toplevel"]).trim();
  // From where the branch left `ref`, so lines changed only upstream don't count.
  const base = git(top, ["merge-base", ref, "HEAD"]).trim();
  const diff = git(top, ["diff", base, "--unified=0", "--no-color", "--no-ext-diff", "--no-renames"]);
  const changed = new Map<string, LineRange[] | "all">();
  for (const [path, ranges] of parseDiff(diff)) if (ranges.length > 0) changed.set(resolve(top, path), ranges);
  // Untracked files count whole, except build output, dependencies and hidden tool directories
  // (a mutation tool's sandbox copy, say) that nobody bothered to ignore.
  const untracked = git(top, ["ls-files", "--others", "--exclude-standard", "-z"]);
  for (const path of untracked.split("\0")) {
    if (path !== "" && !UNTRACKED_NOISE.test(path)) changed.set(resolve(top, path), "all");
  }
  return changed;
};
