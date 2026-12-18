// A checker still running when the mutants' tests start.
import { spawnSync } from "node:child_process";
import { join } from "node:path";

await new Promise((resolve) => setTimeout(resolve, 2000));
const tsc = join(import.meta.dirname, "../../../node_modules/typescript/bin/tsc");
process.exitCode = spawnSync(process.execPath, [tsc, ...process.argv.slice(2)], { stdio: "inherit" }).status ?? 1;
