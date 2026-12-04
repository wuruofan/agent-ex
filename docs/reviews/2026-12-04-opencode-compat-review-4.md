# Review: opencode compat mode (commit `9b41b79`)

Range reviewed: `7c08e21..9b41b79` (feature commit `9b41b79`; `079211a` out of scope).
Spec: `docs/specs/2026-12-03-opencode-version-detection.md`.

## 1. Verdict

**Merge after the two P1 items are addressed; no P0 found.** The runtime behaviour is essentially
correct and the happy paths are covered by real integration tests. The P1s are (a) the "one decision
expression" invariant is violated by a production-dead `buildResolvedArgv` that only tests consume,
and (b) the spec-mandated "`--standalone` + non-zero exit" diagnosability path (`withStandaloneContext`)
has zero test coverage.

Counts: **P0 = 0 · P1 = 2 · P2 = 5**

---

## 2. Findings

### P1-1 — The decision expression exists twice; the canonical copy is dead in production

`src/executors/opencode.ts:200` encodes the spec's canonical ternary:

```ts
const standalone = input.compat === "v2" ? true : input.compat === "v1" ? false : input.probed === "v2";
```

but `buildResolvedArgv` is referenced **only** by `tests/executors-opencode.test.ts` — production
uses a *different* encoding of the same decision:

- `src/opencode-compat.ts:191` — `if (input.compat !== "auto") return { verdict: input.compat, ... }`
- `src/runner.ts:376,378` — `decision.verdict === "v2"` / `... && !resolved.suppressedByServer`

This violates spec §6.4: *"判定式只有这一份（§4 的 `buildResolvedArgv` 内部就它，别在别处再写一遍）"*.
The consequence is a test blind spot: editing `resolveCompat` (the real runtime path) does not turn
the `buildResolvedArgv` tests red, and editing `buildResolvedArgv` turns tests red without changing
runtime. The tests therefore *look* like they pin the decision but do not.

Suggested fix (pick one, keep exactly one expression):
- Make `buildResolvedArgv` accept the already-resolved `standalone: boolean` and have the runner feed
  it `decision.verdict === "v2"`; move the compat→standalone mapping into one shared pure helper used
  by both `resolveCompat` and the runner; or
- Delete `buildResolvedArgv` and test `resolveExtraFlags` + the integration path only, so there is no
  second copy.

(The runtime output is correct today; the integration tests at `tests/integration.test.ts:1117-1270`
cover the real path, so this is a maintenance/spec-invariant defect rather than a live bug.)

### P1-2 — Spec §5.5.1 / §7 "`--standalone` context on non-zero exit" is untested (dead production code)

`src/runner.ts:766` `withStandaloneContext()` is the only defence against the truncated-`stderrTail`
problem: 1.x prints help to stderr (2952 B) and exits 1; `stderrTail` keeps the last 2048 B, which has
no "opencode run" / "unknown option" text. Spec §7 requires:

> **`compat=v2` 撞 1.x**：任务 `failed`，且 `error` 含 `--standalone`（**runner 自带的旗标上下文**，
> 不是 CLI 原文 …）；任务日志里能看到 `opencode run [message..]`。

No test exercises `withStandaloneContext` at all (`grep` over `tests/` finds no `--standalone` in a
runner-failure assertion). Deleting `withStandaloneContext` would leave the whole suite green, even
though it changes user-facing diagnosability. The implementation itself looks correct
(`runner.ts:679-686` applies it in both failure branches, and `standaloneAppended` correctly accounts
for `suppressedByServer` at `runner.ts:378`).

Suggested fix: add an integration test whose fake opencode prints help to stderr and exits 1 when it
sees `--standalone` in argv; assert `status === "failed"`, `error` contains `--standalone`, and the
task log (`task.log_path`) contains the full `opencode run [message..]` text.

### P2-1 — Doctor reports an invalid `executors.opencode.compat` twice

`src/config.ts:227` adds `collectConfigIssues` → `code: "executor.compat"`, which `doctor` already
consumes in the `6b` loop at `src/doctor.ts:631` (registered under `emitKey("executor.compat", name)`).
The new `6c-2` block independently re-reads the same value via `readCompatSetting`
(`src/doctor.ts:779`) and pushes a second `error` finding at `src/doctor.ts:781-786` for the same
field. For `compat: "v3"` the user sees two errors for one problem.

Suggested fix: in the `setting.ok === false` branch, only emit when `setting.source === "env"`
(env is not covered by `collectConfigIssues`); for a bad *config* value rely on the `6b` finding.

### P2-2 — Doctor's invalid-setting fix is wrong for the env-source case

`src/doctor.ts:785` always suggests `agent-ex config set executors.opencode.compat auto`, but when
`setting.source === "env"` the config write has no effect (env wins, spec §6.1). The test
`tests/doctor.test.ts` (invalid env) only asserts `detail`, not `fix`, so this is not caught.

Suggested fix: when `source === "env"`, suggest editing `$AGENT_EX_HOME/.env`
(`AGENT_EX_OPENCODE_COMPAT=auto`) instead of `config set`.

### P2-3 — `compat_probe` event omits `bin`

Spec §9.3 fixes the event shape as `{event:"compat_probe", bin, result, source}`. The runner writes
`setting_ok/compat/source/verdict/...` but never `bin` (`src/runner.ts:341-345, 366-373, 379-384`).
This degrades post-hoc attribution when a profile's `bin` is swapped (the exact case the probe exists
to explain).

Suggested fix: include `bin: executorCfg.bin` in all three `compat_probe` events.

### P2-4 — Probe env is built even for explicit `v1`/`v2`, triggering an extra zen-free fetch

`src/runner.ts:353` computes `probeEnv` (which calls `resolveZenFreeEnv`, an HTTP fetch for
`{model:zen-free}` profiles) *before* `resolveCompat`. For explicit `v1`/`v2` no probe runs, so this
is a wasted up-to-5 s network round-trip per task, then the real attempt resolves again at
`src/runner.ts:630`. Spec §5.2 says explicit values must not trigger a probe — they don't spawn
`run --help`, but this line still does avoidable work/side effect.

Suggested fix: build `probeEnv` inside the `probe: () => ...` closure, or guard with
`setting.compat === "auto"`.

### P2-5 — Doctor probes with `process.env`, not the worker env the runner will use

`src/doctor.ts:797` passes `env: process.env` to `probeCompat`, whereas the runner probes with
`buildAgentEnv(bin, resolveZenFreeEnv(profileEnv).env, pathDirs)` (`src/runner.ts:353`). For an
absolute `bin` this usually does not change `--help`, but a wrapper that reads `HOME`/profile env could
make doctor and runner disagree (false green / false red). Spec §6.3-7 only requires "can the probe
run", but the doctor text ("each task probes it once at start") implies the same probe.

Suggested fix: build the probe env the same way `runner` does (or use a shared helper) before calling
`compatProbe`.

---

## 3. Verification log

| Command | Outcome |
| :-- | :-- |
| `npm run typecheck` | pass (no output) |
| `npx vitest run tests/opencode-compat.test.ts tests/executors-opencode.test.ts tests/config-issues.test.ts tests/config-cmd.test.ts tests/doctor.test.ts` | **240 passed / 5 files** |
| `npx vitest run` (full) | **757 passed, 1 failed / 36 files** |
| `npx vitest run tests/init-e2e.test.ts` | 14 passed, 1 failed (same failure in isolation) |

The single full-suite failure is **unrelated to this commit**:
`tests/init-e2e.test.ts > yes/no 型提问用 (y/N) / (Y/n) 形式`. `git diff 7c08e21..9b41b79 -- src/init.ts
tests/init-e2e.test.ts` is empty. The test assumes a "Use this value? (Y/n)" prompt fires from a
detected preset env var (`src/init.ts:184-186`); this machine has no `MINIMAX_API_KEY` /
`DEEPSEEK_API_KEY` / `OPENAI_API_KEY`, so the prompt is skipped and the assertion can never match.
Environment-dependent pre-existing failure, not caused by `9b41b79`.

Checks performed manually (not tool-asserted):
- Static-import boundary: `grep -rn opencode-compat src/` — only `doctor.ts:778` and `runner.ts:337`
  (both dynamic `await import`), plus comments. `server.ts` / `config.ts` / `opencode-runtime.ts` /
  `executors/*` clean.
- Whitelist text `executors.<name>.compat` present verbatim in `src/cli.ts` (2 lines),
  `src/config-cmd.ts` unknown-key message, `docs/user-guide/configuration.md:79`, README×2.
- `FORBIDDEN_ENV_KEYS` (`NODE_OPTIONS`, `PATH`) + `LD_*`/`DYLD_*` still enforced
  (`src/config-cmd.ts:75-76`).
- No Chinese in non-comment lines of `src/config.ts`, `src/config-cmd.ts`, `src/cli.ts`,
  `src/doctor.ts` (perl scan).
- `withStandaloneContext` has no test references (`grep` over `tests/`).
- Cache only stores `verdict !== null` (`src/opencode-compat.ts:174-176`); key is
  `realpath` then `${cwd}::${bin}` (`src/opencode-compat.ts:126-133`).

Not verified: behaviour against a real opencode 1.19.6 / 2.4.4 binary (no such binary used; no
`npm run build` per instructions).

---

## 4. Coverage gaps

- **§7 "compat=v2 against 1.x → error contains `--standalone`"** — not implemented (see P1-2). Also
  the companion assertion "task log contains `opencode run [message..]`" is absent.
- **§7 probe side-effect boundary** (`service status` stays `stopped`, `opencode.db` mtime unchanged) —
  not tested.
- **§7 real 1.19.6 / 2.4.4 read+write e2e** — not present; only a fake binary.
- **§7 cancel after private server / no residual `opencode serve --stdio`** — not present (spec marks
  this a Phase-2 gate, so acceptable for this commit, but it is the core value of `--standalone`).
- **Structural guard scope** — `tests/opencode-compat.test.ts` guards only `opencode-runtime.ts`,
  `config.ts`, `server.ts`, `executors/opencode.ts`, `executors/types.ts`. Other executor modules
  (`claude.ts`, `file-tools.ts`, `quota.ts`) and `agent-env.ts` are not guarded, though they are clean
  today.
- **Doctor env divergence** — no test asserts the doctor probe sees the same env / bin resolution as
  the runner probe (P2-5).
- **Invalid config `compat` in doctor** — only the env-invalid case is tested; the config-invalid
  double-report (P2-1) has no test to reveal it.
- **`init` wipes `compat`** — documented (`docs/user-guide/configuration.md:185`, README×2) but not
  tested; spec §6.3-8 explicitly accepts doc-only for v1.
- **Wrapper regression call-out** — `docs/user-guide/configuration.md:160,365` names wrapper scripts;
  the English `README.md` describes the failure modes but does not name "wrapper" explicitly. Spec
  §11.5 asks release notes to call wrapper users out by name; `CHANGELOG.md` was not touched in this
  commit.
