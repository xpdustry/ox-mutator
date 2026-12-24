// A checker that gives up, naming no file, on a project with clones in it.
import { spawnSync } from "node:child_process";
import { join } from "node:path";

const tsc = join(import.meta.dirname, "../../../node_modules/typescript/bin/tsc");
const { stdout, status } = spawnSync(process.execPath, [tsc, ...process.argv.slice(2)], { encoding: "utf8" });
const stopped = stdout.includes(".__oxm_");
process.stdout.write(stopped ? `error TS0: stopped\n${stdout.split("\n").filter((line) => !line.includes("error TS")).join("\n")}` : stdout);
process.exitCode = stopped ? 1 : (status ?? 1);
