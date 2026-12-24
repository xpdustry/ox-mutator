#!/usr/bin/env node
if (process.versions.bun) await import("../src/cli.ts");
else await import("../dist/cli.js");
