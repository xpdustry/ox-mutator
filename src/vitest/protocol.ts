/**
 * What the main process and the workers agree on. Kept free of imports: the setup file runs in
 * Vitest workers and loads this through Vite.
 */

/** Test metadata key under which a worker reports what a test covered. */
export const META_KEY = "oxm";

/** Thrown by the guard when an active mutant outlives its timeout, so sync loops end too. */
export const TIMEOUT_MESSAGE = "ox-mutator: mutant timed out";

/** Query parameter marking a test file copy that runs one mutant: `X.test.ts?oxm=<copy>`. */
export const COPY_PARAM = "oxm";

/** Query parameter for local modules re-evaluated for one copy: `X.ts?oxmf=<copy>`. */
export const FRESH_PARAM = "oxmf";

/** Virtual module the copies import first, which activates their mutant. */
export const ACTIVATE_PREFIX = "ox-mutator:activate:";

/** Global holding the worker runtime the setup file installs. */
export const RUNTIME_GLOBAL = "__OXM_RUNTIME__";

/**
 * Test and file coverage, flattened `[lo, hi, lo, hi, …]` point ranges:
 * - `t`: reached while the test (and its `beforeEach`/`afterEach` hooks) ran.
 * - `s`: reached while modules were evaluated or tests collected: static.
 * - `h`: reached in `beforeAll`/`afterAll` hooks of the file.
 */
export interface CoverageMeta {
  readonly name: string;
  readonly t: ReadonlyArray<number>;
}

export interface FileCoverageMeta {
  readonly s: ReadonlyArray<number>;
  readonly h: ReadonlyArray<number>;
}

export interface WorkerRuntime {
  /** Called by a copy's first import: run mutant `id`, ending stuck code after `timeout` ms. */
  activate(id: number, timeout: number): void;
}
