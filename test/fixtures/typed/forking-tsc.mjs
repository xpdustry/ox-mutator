// A launcher like TypeScript 7's `tsc`: the real work runs in a child that outlives it if only
// the launcher is stopped, and recreates the folder it writes its build info to.
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";

const here = process.cwd();
writeFileSync("started", "\n");
const late = `setTimeout(() => { const fs = require("node:fs"); fs.mkdirSync(${JSON.stringify(here)}, { recursive: true }); fs.writeFileSync(${JSON.stringify(`${here}/late-write`)}, "late\\n"); }, 3000);`;
spawn(process.execPath, ["-e", late], { stdio: "inherit" });
