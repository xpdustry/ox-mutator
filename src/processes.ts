import { execFileSync } from "node:child_process";

export const WINDOWS = process.platform === "win32";

/** Stops `pid` and every process it started. Windows has no process groups: `taskkill /t` walks the tree. */
export const killTree = (pid: number): void => {
  try {
    if (WINDOWS) execFileSync("taskkill", ["/pid", String(pid), "/t", "/f"], { stdio: "ignore", windowsHide: true });
    else process.kill(pid, "SIGKILL");
  } catch {
    // Already gone.
  }
};

/** This process's direct children, such as Vitest's fork workers. */
const children = (): number[] => {
  try {
    const listing = WINDOWS
      ? execFileSync(
          "powershell.exe",
          ["-NoProfile", "-NonInteractive", "-Command", `Get-CimInstance Win32_Process -Filter "ParentProcessId=${process.pid}" | ForEach-Object { $_.ProcessId }`],
          { encoding: "utf8", windowsHide: true },
        )
      : execFileSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8" });
    return listing.split("\n").flatMap((line) => {
      const [pid, ppid] = line.trim().split(/\s+/u).map(Number);
      return pid !== undefined && !Number.isNaN(pid) && (WINDOWS || ppid === process.pid) ? [pid] : [];
    });
  } catch {
    return [];
  }
};

/**
 * Kills this process's child processes: the Vitest fork workers. A worker stuck in a sync loop
 * answers neither a cancel nor a close, and would keep the process alive.
 */
export const killChildren = (): void => {
  for (const pid of children()) killTree(pid);
};
