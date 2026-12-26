import { defineConfig } from "vitest/config";

const project = (name: string, BUSY_MS: string) => ({ extends: true as const, test: { name, env: { BUSY_MS } } });

export default defineConfig({ test: { include: ["src/**/*.test.ts"], projects: [project("quick", "100"), project("slow", "3500")] } });
