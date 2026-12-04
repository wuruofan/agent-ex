# Review: opencode compat mode — round 2 (commit `2fd2165`)

Range reviewed: `7c08e21..2fd2165` (focus: the fix commit `2fd2165`; feature commit `9b41b79`).
Spec: `docs/specs/2026-12-03-opencode-version-detection.md` (§4/§5/§6.3/§6.4/§7/§9.3).
Round-1 report: `docs/reviews/2026-12-04-opencode-compat-review-4.md`.

## 1. Fix verification

| id | round-1 claim | status | evidence |
| :-- | :-- | :-- | :-- |
| P1-1 | single canonical decision expression, used by both the runner and `buildResolvedArgv` | **fixed** (structural guard is weaker than claimed — see F1) | `src/executors/opencode.ts:195` `decideStandalone`; `:212` `buildResolvedArgv` calls it; `src/runner.ts:384` runner calls it. `grep 'compat === "v2"' src` = one hit (`opencode.ts:196`), in a comment at `:191` only as `verdict === "v2"`. |
| P1-2 | test the "we appended `--standalone`, CLI exited non-zero" diagnosability path | **fixed** | `tests/integration.test.ts:1039-1045` fake rejects `--standalone` with ~3.5 KB stderr; `:1274-1282` asserts `error` has `--standalone` + `AGENT_EX_OPENCODE_COMPAT` and the log has `opencode run [message..]`. |
| P2-1 | doctor reports an invalid config `compat` exactly once | **fixed** | `src/doctor.ts:784` gates on `setting.source === "env"`; config-sourced value is left to `collectConfigIssues` (`src/config.ts:227-236`, consumed at `src/doctor.ts:631`). Test `tests/doctor.test.ts:1066-1071`. |
| P2-2 | invalid-env fix must point at `.env`, not `config set` | **fixed** | `src/doctor.ts:790`. Test asserts `fix` contains `AGENT_EX_OPENCODE_COMPAT=auto` and not `config set` (`tests/doctor.test.ts:1073-1085`). |
| P2-3 | `compat_probe` carries `{bin, result, source}` | **fixed** | all three writes: `src/runner.ts:341-346` (invalid setting), `:371-377` (probe failure), `:388-393` (success). Test `tests/integration.test.ts:1266-1271`. |
| P2-4 | do not build the probe env for explicit `v1`/`v2` | **fixed but untested** | `src/runner.ts:359-368` builds it inside the `probe` closure; `resolveCompat` only calls it for `auto` (`src/opencode-compat.ts:191-193`). No test goes red if this is reverted (see F2). |
| P2-5 | doctor must probe with the worker's environment | **fixed but not fully isomorphic** | `src/doctor.ts:807-811` builds `buildAgentEnv(...)`; however it picks the first opencode profile and never resolves `{model:zen-free}` (compare `src/runner.ts:362`). See F3. |

### Decision-matrix check (spec §5)

`decideStandalone` implements every reachable cell correctly:

| compat | probed/decision | `decideStandalone` | matrix row |
| :-- | :-- | :-- | :-- |
| `auto` | `v2` | `true` | §5 `auto`+v2 ✅ |
| `auto` | `v1` | `false` | §5 `auto`+v1 ✅ |
| `auto` | `null` | `false` (runner returns `failed` before this is reached) | §5 `auto`+failure ✅ |
| `v1` | anything | `false` | §5 `v1`+1.x and `v1`+2.x (no protection) ✅ |
| `v2` | anything | `true` | §5 `v2`+2.x and `v2`+1.x (loud failure) ✅ |

`resolveCompat` (`src/opencode-compat.ts:191`) still encodes "explicit value wins" to produce the
`verdict` that is logged, while `decideStandalone` encodes it to produce the argv. Today both yield
the same value; this is a semantic duplication that can drift (only the argv side is authoritative in
the test guard). Acceptable for now, worth a comment rather than a code change.

## 2. Test non-vacuity

| test (added/changed in `2fd2165`) | what it pins | red if reverted? |
| :-- | :-- | :-- |
| `executors-opencode.test.ts` `decideStandalone` matrix (`:308-314`) | `compat`/`probed` → boolean | **yes** — direct unit assertions; any wrong mapping fails. |
| `executors-opencode.test.ts` structural guard (`:316-327`) | canonical expr once in `opencode.ts`; runner calls it | **partially** — only scans `opencode.ts` and the exact old runner string; a duplicate in another file / different names/spacing / comment quote passes. See F1. |
| `doctor.test.ts` invalid config once (`:1066`) | no duplicate doctor error | **yes** — reverting `:784` emits a second compat error (`hits.length` becomes 2). |
| `doctor.test.ts` invalid env fix (`:1073`) | fix points at `AGENT_EX_OPENCODE_COMPAT=auto` | **yes** — old fix contains `config set`, so `not.toContain("config set")` fails. |
| `doctor.test.ts` worker env (`:1087`) | probe receives `buildAgentEnv` output, not `process.env` | **yes** — reverting to `env: process.env` makes `seen.PATH === process.env.PATH`. It does not pin profile-env inclusion (dropping `ocProfile.env` would still pass). |
| `integration.test.ts` event `bin`/`result` (`:1266`) | §9.3 shape | **yes** — old event lacks `bin` and has `verdict` instead of `result`; `toMatchObject` fails. |
| `integration.test.ts` `compat=v2` vs 1.x (`:1274`) | `withStandaloneContext` + full log | **yes** — the fake's stderr contains no `--standalone`/`AGENT_EX_OPENCODE_COMPAT`; removing `withStandaloneContext` fails both assertions. Fake is isolated (one `profileEnv`, fresh `home` per test). |
| 3 changed assertions `verdict:`→`result:` (`:1134,1212,1223`) | event field rename | **yes** — writing `verdict` again leaves `result` undefined. |
| `opencode-compat.test.ts` import-guard expansion (`:208-221`) | per-file static-import ban | **yes by construction** — each entry is a separate test; a static import fails it. |
| P2-4 lazy env | — | **no test** — no test counts `resolveZenFreeEnv`/fetch calls; the existing "explicit compat does not probe" test uses a non-zen profile. See F2. |
| doctor `buildAgentEnv` catch (`:810`) | no-crash fallback | **no test** — removing the try/catch cannot be detected. |

## 3. Verdict

**Can merge.** No P0 and no P1 remain; the seven round-1 fixes are real and the runtime path is
correct. The remaining items are P2 follow-ups (test/claim precision and one doctor-env
isomorphism gap).

Counts from this round: **P0 = 0 · P1 = 0 · P2 = 5**.

## 4. Findings

### F1 (P2) — The structural guard does not enforce the invariant it claims

`tests/executors-opencode.test.ts:320-321`:

```ts
const canonical = /compat === "v2" \? true : compat === "v1" \? false : probed === "v2"/g;
expect(oc.match(canonical)?.length ?? 0).toBe(1);
```

This only reads `src/executors/opencode.ts`; the test name says "判定式在 `src/` 里只出现一次", and
the spec revision says the guard pins "规范表达式在 `src/` 里只出现一次"
(`docs/specs/2026-12-03-opencode-version-detection.md:520-522`). A second copy in `runner.ts`,
`doctor.ts` or any other `src/` file is not seen. The runner half only rejects the exact literal
`decision.verdict === "v2"` (`:325`), so `probe.verdict === 'v2'`, `setting.compat !== "v1" && …`,
or the ternary with different variable names/spacing all pass. Conversely, the regex is brittle:
reformatting the canonical line (prettier/parens) or quoting it in a comment inside `opencode.ts`
turns it red. It is a useful smoke test, not the invariant the spec/commit message describes.

Suggested fix: scan every `src/**/*.ts`, strip comments like the import guard does, and forbid the
ternary shape by variable-agnostic tokens plus a separate rule "`probed` is only compared inside
`decideStandalone`"; or simply assert `grep`-style that `=== "v2"`/`=== "v1"` on a `compat`-like
name appears only in `decideStandalone`/`resolveCompat`.

### F2 (P2) — P2-4 (lazy probe env) has no regression test

`src/runner.ts:359-368` moved `buildAgentEnv(... resolveZenFreeEnv(...))` inside the `probe`
closure. Reverting it to the eager form (`const probeEnv = …` before `resolveCompat`) leaves the
whole suite green: the "explicit compat skips probing" tests use a non-zen profile, so
`resolveZenFreeEnv` is a zero-cost pass-through and no probe log line changes. The P2-4 defect
(an extra up-to-5 s model-list fetch on `compat=v1/v2`) can silently come back.

Suggested fix: add a runner/integration test with a `{model:zen-free}` profile and an injectable
fetch counter (or a stub `resolveZenFreeEnv`) asserting the fetch happens zero times for an explicit
`compat`, once for `auto`.

### F3 (P2) — Doctor's probe env is still not the runner's env, and the "every task fails" wording overreaches

`src/doctor.ts:804-811`:

```ts
const ocProfile = Object.values(c.profiles ?? {}).find(
  (p) => …?.executor === "opencode",
) as { env?: …; path_dirs?: string[] } | undefined;
let probeEnv = process.env;
try { probeEnv = buildAgentEnv(ocBin, ocProfile?.env ?? {}, ocProfile?.path_dirs); } catch {…}
```

The runner builds its probe env per task (the task's `profile`), with the zen-free placeholder
resolved: `src/runner.ts:362`. Doctor instead: (a) picks the first opencode profile in config order,
not necessarily the default/profile a task will use; (b) passes `{model:zen-free}` unresolved;
(c) omits `cwd` (runner uses `task.project_path`, spec §4.3 requires isomorphism); (d) silently
falls back to `process.env` when a profile `{env:VAR}` placeholder cannot be resolved. Consequences:

- per-profile `path_dirs`/env that a wrapper needs may make doctor red while the task's profile
  works (and vice versa);
- if `opencode run --help` loads config, the unresolved `{model:zen-free}` can behave differently
  from the runner's resolved env;
- the finding says `Every task will fail` (`src/doctor.ts:821`) although only one arbitrary profile
  was probed.

Suggested fix: factor a shared `buildProbeEnv(profile)` helper (resolve zen-free best effort, same
`cwd`-agnostic best effort), probe the default/profile set rather than the first arbitrary one, and
soften the wording to "tasks using this executor profile may fail" unless all profiles were probed.
When `buildAgentEnv` throws, report the placeholder problem instead of silently probing with
`process.env`.

### F4 (P2, pre-existing) — Spec §4 still declares `resolveExtraFlags(...): string[]`

`docs/specs/2026-12-03-opencode-version-detection.md:172`:

```ts
export function resolveExtraFlags(extraFlags: string[], standalone: boolean): string[];
```

The implementation returns `ResolvedExtraFlags` (`{flags, suppressedByServer}`, `src/executors/opencode.ts:162-184`)
and callers use `.flags`/`.suppressedByServer` (`src/runner.ts:385`). This predates `2fd2165` but
contradicts the current code; the §6.4 table is the accurate description. Update the §4 signature.

### F5 (P2, pre-existing) — A throwing `buildAgentEnv` still leaves the task in `running`

Unrelated to compat, but surfaced by the review question "can a task still end up in `running`?":
runner claims the task at `src/runner.ts:300`, then calls `loadConfig` (`:306`) and later
`buildAgentEnv` in the probe closure (`:362`) and the attempt loop (`:645`). `buildAgentEnv` calls
`resolveEnvPlaceholders`, which throws on a missing `{env:VAR}` (`src/config.ts:49-63`); the
top-level handler (`src/runner.ts:861-865`) exits without `finalize`, so the task stays `running`.
The probe-failure and invalid-setting paths are correctly finalized; this env-resolution path is
not. Doctor's new try/catch (`src/doctor.ts:810`) hides exactly this failure from the health check.

Suggested fix (separate ticket): wrap the env build in the runner and `finalize(..., "failed", …)`
with the placeholder name, and let doctor report the same placeholder error instead of falling back
to `process.env`.

## 5. Verification log

| Command | Outcome |
| :-- | :-- |
| `npm run typecheck` | pass (no output) |
| `npx vitest run tests/opencode-compat.test.ts tests/executors-opencode.test.ts tests/doctor.test.ts` | 158 passed / 3 files |
| `npx vitest run tests/integration.test.ts -t "opencode compat"` | 14 passed / 22 skipped |
| `npx vitest run tests/integration.test.ts -t "拒绝 --standalone"` (5 repeats) | 1 passed each time (no flake observed) |
| `npx vitest run` | **773 passed, 1 failed / 36 files** |
| `git show 2fd2165` | reviewed all 10 files |

The single full-suite failure is the environment-dependent `tests/init-e2e.test.ts` case
("yes/no 型提问用 (y/N) / (Y/n) 形式"), reproduced in isolation; `src/init.ts` is untouched by
`2fd2165`. Not a defect of these commits.

Manual checks not tool-asserted: every `_runner` log consumer (`src/report.ts` `assistantTexts`,
`src/wait.ts` via `extractReport`, `src/tools/status.ts` reading DB `result`) ignores a
`type:"_runner"` event, so the new `result` field in `compat_probe` cannot be mistaken for an agent
result or the final report. `grep 'compat_probe|verdict' src scripts skills` shows no other consumer.

## 6. Coverage gaps

- No real `opencode` 1.19.6 / 2.4.4 binary was used; the help-flow and `--standalone` rejection are
  simulated. The live behaviour of `run --help` under a zen-free `OPENCODE_CONFIG_CONTENT` (does it
  load/validate config before printing help?) is the main unverified input to F3.
- Whether the real 1.x help is >2048 B and therefore truncated is only modelled by the fake
  (`tests/integration.test.ts:1043`); the spec's 2952 B measurement is not re-proven.
- Wrapper-script behaviour that depends on `cwd` (doctor does not pass a project path) is not
  covered; only the runner's `cwd = project_path` is.
- Cancel/timeout of a 2.x private server, and `--session` resume under `--standalone` (spec §12)
  still need real binaries.
- The doctor compat tests assume `AGENT_EX_OPENCODE_COMPAT` is unset in the invoking environment;
  an externally set value would change several assertions (and the `finally` blocks delete it).
