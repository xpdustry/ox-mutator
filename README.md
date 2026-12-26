# ox-mutator

Fast mutation testing for TypeScript and Vitest.

ox-mutator makes small changes to your code (`<` to `<=`, `true` to `false`, dropping a method call) and runs your tests against each one to find gaps in your test suite. It parses with [`oxc-parser`](https://oxc.rs), runs through your project's own Vitest config without copying the repository, type checks survivors so compile errors don't count as test gaps, and includes Effect-aware mutators.

## Install

Install ox-mutator directly from GitHub. The target project needs Vitest >= 4.1.
Vitest browser mode is unsupported.

### Bun >= 1.5

Bun runs the TypeScript source directly, including from GitHub tarballs with install scripts disabled.

```sh
bun add -d github:xpdustry/ox-mutator
bun --bun ox-mutator -m src/routing.ts
```

### Node >= 26 and pnpm

pnpm builds the JavaScript on install. First add ox-mutator to `allowBuilds` in your `pnpm-workspace.yaml`.

```yaml
allowBuilds:
  ox-mutator@git+https://github.com/xpdustry/ox-mutator.git: true
```

```sh
pnpm add -D github:xpdustry/ox-mutator
```

## Usage

Pass at least one of `-m` (`--mutate`) or `-s` (`--since`):

```sh
ox-mutator -m src/routing.ts                         # mutate one file, auto-discover its tests
ox-mutator -m src/routing.ts:40-56                   # mutate only lines 40 to 56
ox-mutator --since origin/main                       # mutate only lines changed since a git ref
ox-mutator -m 'src/**/*.ts' -t 'src/**/*.test.ts'    # explicit globs for source and test files
ox-mutator --cwd packages/server -m src/lock.ts --min-score 90
```

### Options

| Option | Description |
| --- | --- |
| `-m, --mutate <spec>` | File or glob, optionally `:line` or `:start-end`. Comma-separated or repeated. |
| `-s, --since <ref>` | Mutate only lines changed since a git ref (includes uncommitted and untracked files). |
| `-t, --testFiles <files>` | Test files or globs. Defaults to co-located tests, or tests importing the target. |
| `-c, --config <file>` | Vitest config file. Defaults to the nearest `vitest.config.*` or `vite.config.*`. |
| `--cwd <dir>` | Working directory for resolving paths. |
| `--timeout <ms>` | Maximum time per mutant in ms (default `10000`), or twice the test's own time without mutants if that is longer. |
| `--timeout-factor <n>` | Multiplier on baseline test duration (default `5`). |
| `-j, --concurrency <n>` | Number of Vitest workers (default CPU count − 1, or fewer to leave each about 2 GB of the free memory, cgroup limits included). |
| `--ignore-static` | Skip mutants executed while modules load. |
| `--isolate` | Keep Vitest's `isolate` setting instead of sharing warm workers. |
| `--mutators <names>` | Run only these mutators (comma-separated). |
| `--exclude-mutators <names>` | Skip these mutators (comma-separated). |
| `--no-effect` | Skip the Effect mutators. |
| `--no-typecheck` | Skip type checking survivors. |
| `--typecheck-cmd <cmd>` | Type checker command (default: the first of `tsrs`, `tsgo` and `tsc` in a `node_modules/.bin`, the nearest one). |
| `--dry-run` | List generated mutants without running tests. |
| `--json` | Print the report as JSON. |
| `--all` | Include every mutant in output, not only survivors. |
| `--min-score <pct>` | Exit with code `1` if the mutation score is below this percentage. |
| `-h, --help` | Print help. |

Progress goes to stderr: one updating line on a terminal, a line every 30 seconds elsewhere. The report alone goes to stdout.

### Exit codes

- `0` — Run completed (and met `--min-score`, if set).
- `1` — Mutation score is below `--min-score`.
- `2` — Invalid options/config, tests fail without mutants, or some mutants' tests never finished (`NotRun`).

### Disabling mutants

Use `ox-mutator-disable-next-line` for the next line, `ox-mutator-disable-line` for the same line, or `ox-mutator-disable` for the rest of the file. List mutator names to limit what is disabled, or omit them to disable all mutators:

```ts
// ox-mutator-disable-next-line StringLiteral, EqualityOperator
const version = "1.0.0";

const limit = count + 1; // ox-mutator-disable-line ArithmeticOperator

/* ox-mutator-disable */
```

## Mutators

| Mutator | Changes |
| --- | --- |
| `ArithmeticOperator` | `+` ↔ `-`, `*` ↔ `/`, `%` → `*` (skips string `+`) |
| `AssignmentOperator` | `+=` ↔ `-=`, `*=` ↔ `/=`, `%=` → `*=`, `&&=` ↔ `\|\|=`, `??=` → `&&=` (skips string `+=`) |
| `EqualityOperator` | `===` ↔ `!==`, `==` ↔ `!=`, `<` → `<=`/`>=`, `<=` → `<`/`>`, `>` → `>=`/`<=`, `>=` → `>`/`<` |
| `LogicalOperator` | `&&` ↔ `\|\|`, `a ?? b` → `a` |
| `BooleanLiteral` | `true` ↔ `false` |
| `ConditionalExpression` | `if`/ternary conditions → `true`/`false`; loop conditions → `false` |
| `UnaryOperator` | `!x` → `x`, `-x` ↔ `+x` |
| `UpdateOperator` | `++` ↔ `--` |
| `BlockStatement` | Non-empty block → `{}` (skips constructors and directive blocks) |
| `StringLiteral` | `"x"` → `""`, `""` → `"ox-mutator"`, template literals → `` `` `` / `` `ox-mutator` `` (skips imports, keys, JSX attributes, directives, and descriptive strings) |
| `ArrayDeclaration` | `[a, b]` → `[]`, `new Array(n)` → `new Array()`, `Array(n)` → `Array()` |
| `MethodExpression` | Drops `trim*`/`to*Case`/`filter`/`sort`/`reverse`/`slice`/`substring`; swaps `startsWith` ↔ `endsWith`, `some` ↔ `every`, `Math.min` ↔ `Math.max` |
| `OptionalChaining` | `a?.b` → `a.b`, `f?.()` → `f()`, `a?.[k]` → `a[k]` |
| `Regex` | Drops `^`/`$` anchors and quantifiers, negates character classes, flips `\d`/`\w`/`\s` and lookarounds |
| `EffectFailure` | `Effect.fail*`/`die*` → `Effect.void`; `yield* new MyError()` → `undefined` |
| `EffectStep` | Drops standalone `yield* step` statements in `Effect.gen`/`Effect.fn` |
| `EffectGuard` | `filterOr*` predicates → `() => true`; `when` ↔ `unless` (Effect 3) or `when` forced `true`/`false` (Effect 4) |
| `EffectCombinator` | Drops piped `catch*`, `orElse*`, `tap*` (except log taps), `retry*`, `timeout*`, `ensuring`, `on*`, and every other `Effect.fn`/`fnUntraced` pipeable, such as `Effect.uninterruptible` (except spans, annotations and `asVoid`) |
| `EffectPredicate` | Swaps `Option.isSome` ↔ `isNone`, `Either.isRight` ↔ `isLeft`, `Exit.isSuccess` ↔ `isFailure`, `Result.isSuccess` ↔ `isFailure` |

Logging calls (`console.*`, `Console.*`, `Effect.log*`, `Effect.annotate*`) and descriptive strings (error messages, spans, tags) are skipped automatically. The Effect mutators follow the file's Effect imports and adapt to your installed Effect version (3 or 4).

## JSON report

Pass `--json` for a machine-readable report (add `--all` to include every mutant under `mutants`; some fields omitted below):

```json
{
  "tool": "ox-mutator",
  "schemaVersion": 1,
  "wallTimeMs": 3451,
  "summary": {
    "total": 193,
    "killed": 162,
    "survived": 22,
    "timeout": 0,
    "noCoverage": 9,
    "compileErrors": 0,
    "notRun": 0,
    "score": 83.94
  },
  "files": [{ "file": "src/routing.ts", "mutants": 193, "score": 83.94 }],
  "survivors": [
    {
      "id": 186,
      "file": "src/routing.ts",
      "line": 149,
      "column": 52,
      "mutator": "EqualityOperator",
      "original": "left < right",
      "replacement": "left <= right",
      "status": "Survived",
      "static": false,
      "coveredBy": ["routing > orders routes longest first"]
    }
  ]
}
```

`score` is `(killed + timeout) / (killed + timeout + survived + noCoverage)` as a percentage. Compile errors are excluded from the score, and so are mutants whose tests never finished (`notRun`).

## Limitations

- **Node environments only.** Vitest browser mode is not supported.
- **Shared workers by default.** Test files run with `isolate: false` for speed; if your tests expect fresh module state per file, pass `--isolate`.
- **Sequential per-test coverage.** `describe.concurrent` can blur which tests cover a mutant.
- **Code run in setup files.** Mutants only activate after Vitest setup files finish, so module-level code executed during setup files is not mutated.
- **Survivor type checking.** Requires a git repository, a `tsconfig.json`, and `tsrs`, `tsgo`, or `tsc` in `node_modules/.bin` (or `--typecheck-cmd`); otherwise type checking is skipped. So is a project that has type errors without mutants.

## Development

```sh
pnpm install
pnpm test
pnpm typecheck
pnpm build
```
