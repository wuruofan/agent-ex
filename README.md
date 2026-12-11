# agent-ex

**Dispatch and review with *external* agents.**

> English README · [中文版 →](https://github.com/wuruofan/agent-ex/blob/main/docs/README.zh-CN.md)
>
> Changelog: [CHANGELOG.md](https://github.com/wuruofan/agent-ex/blob/main/CHANGELOG.md)

`agent-ex` is an MCP server: you dispatch a self-contained ticket, an AI coding agent works on it in
a detached background process, task state lives in a SQLite task store, and the final report is
extracted from the runner log. A long job never blocks your own conversation.

Package [`agent-ex-mcp`](https://www.npmjs.com/package/agent-ex-mcp), command `agent-ex`; data
directory `~/.agent-ex`, override with `AGENT_EX_HOME`.

Three collaboration shapes, all of them just a different `submit` prompt. No extra tool needed:

| Shape | How |
| :--- | :--- |
| **Delegate implementation** | `submit(prompt=<self-contained ticket>)` → the worker does the job → `agent-ex wait` brings back the result |
| **Draft a plan independently** | `submit(prompt="read docs/ and the code, write a design to docs/plans/x.md")` |
| **Cross-review** | `submit(prompt="review docs/plans/x.md, list concrete problems by feasibility / gaps / contradictions")` |

## Features

- **External executors**: tasks run in a detached process tree; poll with `status`, stop with `cancel`.
- **Task state machine**: `queued → running → (needs_input → running → …) → completed | failed | cancelled`, up to 5 continuation rounds.
- **Multi-agent, multi-provider**: built-in `claude` and `opencode` executors; each profile carries its own env, model and PATH additions.
- **`needs_input` continuation**: when the agent asks a question the task parks in `needs_input`; feed the answer back with `submit(continue_of=…)`.
- **Transient-error retry**: 429 / 529 / 5xx / connection resets are retried (3 attempts, backoff 30s → 60s). Timeouts and hard failures are never retried.
- **Feishu (Lark) notifications**: a card is pushed when a task reaches a terminal state; `dry_run` lets you debug without sending.
- **No secrets in `config.json`**: the config only holds `{env:VAR}` placeholders; the real values live in `$AGENT_EX_HOME/.env` (mode 600, never in git).
- **Self-diagnosis and restart**: `version` reports the build's `gitSha`; `restart` makes the server exit so the host respawns it with the current build. Running workers are unaffected.

## Requirements

- Node.js **>= 22.5** (the server and the runner both use `node:sqlite`)
- **macOS or Linux.** Windows is **not supported yet**: the runner assumes POSIX process semantics
  (`command -v`, negative-pid `kill`, and spawning `.cmd` shims without a shell). Linux x64 is
  verified in CI on every push (the whole suite, plus the opencode 1.x / 2.x contract against real
  binaries); macOS arm64 is the platform it is developed on. Other POSIX targets (macOS x64, Linux
  arm64) are expected to work but are not in CI.
- A local agent CLI, `claude` or `opencode`. **If you have neither**, `init` offers to download
  opencode for you (~174 MB, MIT licence, into `$AGENT_EX_HOME/runtime/`) and configure it against
  opencode's free zen models, so no API key is needed to get started.

## Security

Workers run with the agent CLI's **permission prompts skipped** (`claude --dangerously-skip-permissions`,
`opencode --auto`). There is no second confirmation. Use it on your own machine, in directories you trust,
and think about what permissions you are handing the worker.

## Install

```bash
npm i -g agent-ex-mcp
# or, without installing:
npx -y agent-ex-mcp@latest init
```

The `-mcp` suffix is because npm's package-name similarity guard rejects `agent-ex` (it collides with
the taken `agentex`); the installed command is `agent-ex`.

## Quick start

### Let your main agent do it

Paste this into the agent you are working with. It can run commands, read files, and knows where its
own MCP config lives:

```
Install and configure the agent-ex MCP server (https://github.com/wuruofan/agent-ex):
1. Run npx -y agent-ex-mcp@latest init --yes, adding --download-opencode if this machine has neither claude nor opencode
2. Write the registration snippet init prints into your own MCP config, using its absolute command/args paths
3. Run agent-ex skill install, which installs agent-ex-dispatch
4. Call agent_ex_version to confirm the server answers, then agent_ex_doctor
Notes: Codex needs default_tools_approval_mode = "approve" on the server's table, or every call stops for
an allow prompt; AGENT_EX_HOME goes in the env block only when it is not the default; some clients also
need you to trust or switch the server on in their UI.
```

### By hand

```bash
agent-ex init
```

`init` is interactive: it probes for claude / opencode, asks for the provider and the keys, writes
`config.json` + `.env` (with neither installed it asks whether to download a pinned opencode, ~174 MB),
and ends by printing a ready-to-paste **MCP registration snippet**. Paste it into the file for your
client:

| Client | Config file | Format |
| :--- | :--- | :--- |
| WorkBuddy | `~/.workbuddy/mcp.json` | JSON |
| Trae SOLO CN (macOS) | `~/Library/Application Support/TRAE SOLO CN/User/mcp.json` | JSON |
| Codex (ChatGPT desktop app) | `~/.codex/config.toml` | TOML |
| MiniMax Code | `~/.minimax/mcp.json` | JSON |

Those four are the clients this server has actually been registered in; anything else that reads a
standard `mcpServers` map takes the same block. Codex is TOML: `[mcp_servers.agent-ex]` plus
`command` / `args` and the approval line above.

#### The snippet

```json
{
  "mcpServers": {
    "agent-ex": {
      "command": "/abs/path/to/node",
      "args": ["/abs/path/to/node_modules/agent-ex-mcp/dist/server.js"]
    }
  }
}
```

Only `command` and `args`: `path_dirs` / `executors` / `profiles` are `config.json` fields, not MCP
registration, and `env` is only needed when `AGENT_EX_HOME` is not the default. Both paths **must be
absolute**: clients spawn the server without inheriting your shell `PATH`, and what `init` prints is
the resolved path.

### Use it

```
Use agent-ex to dispatch a background worker that reads docs/plans/x.md and implements it, then wait for the terminal state and bring the report back
```

A terminal state pushes a Feishu notification (if `init` configured a webhook). Re-running `init` is a
**full overwrite** of `config.json`; change one setting with `config set` / `profile set`, or see the
[init guide](https://github.com/wuruofan/agent-ex/blob/main/docs/user-guide/init.md).

## Recommended: the strong model thinks, the free model works

Keep your paid agent on the thinking: spec, plan, cross-review, sign-off. Put the **executor** on
opencode's free zen models. One command, no key, no per-token bill for the part that types:

```bash
agent-ex profile create opencode-zen-free --use
```

> **Privacy:** on the free zen models, the task prompt and the files the worker reads are sent to
> `opencode.ai`. The free pool rotates and can rate-limit (429), so an affected task fails with a
> readable reason instead of hanging.

Then drive it as a **loop** rather than one giant ticket: `submit` → `agent-ex wait` → verify the
result yourself → `submit` the next one (`continue_of` when the worker stopped at `needs_input`).
Serial for anything that writes files, parallel only for read-only reviews. The dispatch skill below
encodes the whole routine, review gates included.

## Optional: install the dispatch skill

The MCP tools are the low-level capability. The **dispatch skill** is the convention layered on top:
when to delegate, how to write a self-contained ticket, why two *write* tasks must not run in the same
directory, how to continue a `needs_input` task, and when not to delegate at all.

The skill ships **inside the npm package**, so installing it is one command:

```bash
agent-ex skill install
```

It does three things:

1. copies `skills/agent-ex-dispatch` into `~/.agents/skills/agent-ex-dispatch`
   (the shared directory of the Agent Skills spec);
2. writes `.agent-ex-skill.json` next to it, recording the **version** and a content fingerprint.
   `agent-ex skill status` and `agent-ex doctor` use it to tell "which version is installed";
3. symlinks it into every host that is present on this machine and should have it
   (Claude Code, Cursor, Windsurf, Trae, Trae CN, GitHub Copilot, Gemini CLI, OpenCode, Droid,
   Amp, Qwen Code, MiniMax Code, CodeBuddy, WorkBuddy).

Things worth knowing:

- **Version stays in sync with the CLI.** The skill's version *is* the `agent-ex-mcp` version that
  shipped it. Published packages are immutable, so an installed skill always matches your CLI.
  Re-run `agent-ex skill install` after upgrading; it asks before replacing anything.
- **It never overwrites foreign content.** If the target path already holds a real directory that
  agent-ex did not install, the command aborts and changes nothing.
- **Hosts that bridge themselves are skipped.** WorkBuddy only scans `~/.workbuddy/skills`, but most
  WorkBuddy installs ship an auto-bridge script (`~/.workbuddy/hooks/sync-agents-skills.sh`) that
  mirrors `~/.agents/skills` itself. Without that script, name it explicitly:
  `agent-ex skill install --agent workbuddy`.
- **Hosts that read the shared directory are never linked.** Codex, Cline and Zed read
  `~/.agents/skills` itself, so a link could only point back at the canonical copy.
  `agent-ex skill status` lists them as "reads ~/.agents/skills — no link needed".
- **Pick hosts yourself with `--agent`.** By default agent-ex links the hosts it finds on this
  machine (their config directory exists: `~/.claude`, `~/.cursor`, `~/.config/opencode`, …).
  `--agent <name>` restricts the install to the hosts you name and links them without asking:

  ```bash
  agent-ex skill install --agent cursor --agent claude-code   # ids and aliases both work
  agent-ex skill install --agent '*'                          # every host that needs a link
  agent-ex skill remove --agent cursor                        # that host only; the rest stays
  ```

  An unknown name is an error, and nothing gets written.
- **Non-interactive shells refuse to run it** (exit code 2) unless you pass `--yes`:
  `install` / `remove` create, re-point and delete things. `--yes` means "answer every question
  with yes", **not** "link every host".

Inspect with `agent-ex skill status` (read-only), uninstall with `agent-ex skill remove`.

## CLI commands

`agent-ex` is both the MCP server and the entry point for a few operational commands:

| Command | What it does |
| :--- | :--- |
| `agent-ex init` | Interactive onboarding (detects CLIs, writes `config.json` + `.env`). Re-running overwrites `config.json`; it lists the diff and asks first, and backs up the old file. If **no** agent CLI is installed it offers to download opencode (~174 MB, MIT) instead of aborting. |
| `agent-ex init --yes` | Non-interactive: accept every default and write the config without prompting. **Never downloads anything**: with no agent CLI it exits 2 and prints the command to run. `-y` works as a short form. |
| `agent-ex init --yes --download-opencode` | Same, but allowed to download opencode when no agent CLI is found. This is the one to use when an assistant sets the machine up for you. |
| `agent-ex doctor` | Health check: aggregates the evidence for "does the notification path work" into a verdict + cause + copy-pasteable fix. Also flags a **worker PATH gap** (a command such as node/npm/bun/git that the worker's own PATH cannot resolve, even though your shell can) with the exact `profile set ... path_dirs` command to close it. **Read-only.** |
| `agent-ex doctor --fix` | Auto-fixes *deterministic* defects (empty keyword, stale brand name, a plaintext webhook left in `config.json`). Never touches `dry_run` (that is your preference) nor a custom keyword (that is your bot's UI). |
| `agent-ex doctor --send` | Additionally sends a self-test card whose body deliberately contains no product name. |
| `agent-ex config list` | Shows profiles / executors / notify / defaults. |
| `agent-ex config set <key> <value>` | Changes one field. Whitelist: `notify.dry_run`, `notify.keyword`, `defaults.timeout_sec`, `executors.<name>.bin`, and `executors.<name>.compat`. |
| `agent-ex profile list` | Lists all profiles (marks the default one). |
| `agent-ex profile use <profile>` | Switches the default profile. |
| `agent-ex profile create <built-in> [--bin <path>] [--use]` | Materialises a built-in preset (`opencode-zen-free`, a zero-key opencode free-model profile). Without `--use` it only creates; with `--use` it also becomes the default profile. |
| `agent-ex profile set <profile> <KEY> <value>` | Changes a profile's env, or `executor` (which executor it uses), `path_dirs` (extra absolute PATH directories for the worker), or `cost` (`free` / `metered`, whether dispatching to this profile may cost money). |
| `agent-ex wait <task_id>` | Blocks until the task is terminal (or needs input) and prints the worker's final report. |
| `agent-ex skill install` | Installs the dispatch skill from the package and links it into the hosts that should have it. `--agent <name>` restricts it to the hosts you name. |
| `agent-ex skill remove` | Uninstalls: removes the host symlinks and the installed copy. **Only symlinks**: a real directory is never touched; the exit code is non-zero if anything was left behind. |
| `agent-ex skill status` | Read-only: where it is installed, which version, which hosts are not linked yet. |

There is a matching `agent_ex_doctor` MCP tool, so an agent can diagnose itself without you
copy-pasting commands.

### `agent-ex wait`

```bash
agent-ex wait task_abc123                    # wait for a terminal state or needs_input
agent-ex wait task_abc123 --once             # check once and return
agent-ex wait task_abc123 --max-wait-sec 900 # pick your own window
```

stdout is machine-readable `KEY=VALUE`; the **exit code is the contract**: `0` terminal, `5`
needs_input (not terminal; answer and wait again on the same id), `2` timeout, `3` not found, `6`
database unreadable (an environment problem, not a task problem), `4` bad arguments. Full contract:
[task lifecycle](https://github.com/wuruofan/agent-ex/blob/main/docs/user-guide/state-machine.md).

## MCP tools

| Tool | Arguments | Returns |
| :--- | :--- | :--- |
| `agent_ex_submit` | `prompt` (required), `project_path`, `profile`, `continue_of`, `timeout_sec`, `allow_metered` | `{ task_id, status, rounds }` |
| `agent_ex_status` | `task_id`, `include_finished` (0.3.1+), `limit` | task fields; `question` when `needs_input` |
| `agent_ex_cancel` | `task_id` (required) | current state (idempotent on terminal tasks) |
| `agent_ex_version` | — | `{ version, gitSha, buildTime }` |
| `agent_ex_doctor` | `send` (optional) | findings with severity / detail / fix |
| `agent_ex_restart` | — | the server exits; the host respawns it |

> Tool names are sometimes prefixed by the host (e.g. `mcp__agent-ex__agent_ex_submit`).

The server is stateless; everything lives in `tasks.db`. `restart` does not affect running workers
(they live in their own process groups) nor other live server instances.

## Configuration

```jsonc
{
  "executors": {
    "claude":   { "bin": "/abs/path/to/claude", "extra_flags": ["--dangerously-skip-permissions"] },
    "opencode": { "bin": "/abs/path/to/opencode", "extra_flags": ["--auto"] }
  },
  "profiles": {
    "minimax-3": {
      "executor": "claude",
      "cost": "metered",
      "env": {
        "ANTHROPIC_BASE_URL": "https://api.minimaxi.com/anthropic",
        "ANTHROPIC_AUTH_TOKEN": "{env:MINIMAX_API_KEY}",
        "ANTHROPIC_MODEL": "MiniMax-M3[1m]"
      }
    }
  },
  "notify": {
    "feishu_webhook_url": "{env:FEISHU_WEBHOOK_URL}",
    "dry_run": true,
    "keyword": "agent-ex"
  },
  "defaults": { "profile": "minimax-3", "timeout_sec": 3600 }
}
```

| Field | What it does |
| :--- | :--- |
| `executors.<name>.bin` | Where the agent CLI lives. **A bare command name or an absolute path both work.** |
| `executors.opencode.compat` | `auto` (default) / `v1` / `v2`: how agent-ex adapts to opencode 1.x vs 2.x. See "opencode compat" below. |
| `profiles.<name>.env` | Environment for the agent process. `{env:VAR}` placeholders are resolved at task runtime. **Never put `PATH` / `NODE_OPTIONS` / `LD_*` / `DYLD_*` here**: that is the worker's process-loading surface, i.e. arbitrary code execution. |
| `profiles.<name>.path_dirs` | Extra **absolute** directories appended to the worker's `PATH`. This is the only supported way to extend the worker's PATH. `"path_dirs": []` means "no extras, deliberately" (doctor stops suggesting dirs); an absent field means "never configured" (doctor suggests them). |
| `profiles.<name>.cost` | `"free"` or `"metered"`: whether dispatching to this profile may cost money. **Undeclared means `metered`**, so switching *to* this profile (when it is not the one currently configured) needs `allow_metered: true`. Declare `"free"` only when you are sure it costs nothing; doctor warns when it cannot verify that for you. |
| `notify.dry_run` | `true` (default) prints the card to stderr instead of sending it. |
| `notify.keyword` | The keyword appended to every card. Defaults to `agent-ex`; it must match the keyword registered on the bot side. |
| `defaults.profile` / `defaults.timeout_sec` | Default profile, and the per-round timeout in seconds. |

Secrets never live in `config.json`: write `{env:VAR}` placeholders there and the real values into
`$AGENT_EX_HOME/.env` (mode 600, auto-loaded by the server at startup).

**Cost gate.** The gate catches one shape: the agent **switching to a paid profile on its own**.
Dispatching to the profile you currently have configured (`defaults.profile`) is never blocked (that
is your own choice, paid or not), and neither is switching to a free profile. What needs
`allow_metered: true` is a switch to a *different*, metered profile, and the caller may only pass it
when you explicitly asked for that profile or agreed to pay. The flag is **per dispatch**: a quota
error, an exhausted free pool, a timeout or a failed run is *not* an agreement to pay, so a failed
run must not be retried with the flag added. The effective cost of every dispatch is recorded on the
task row and shown by `agent_ex_status` and in the terminal card footer (`计费档` / `免费档` / `未记录`).
See §2.1 of the [configuration guide](https://github.com/wuruofan/agent-ex/blob/main/docs/user-guide/configuration.md).

**opencode compat (1.x vs 2.x).** agent-ex probes *capability*, not a version number: before an
opencode task starts it runs `bin run --help` once and passes `--standalone` only when that help
lists it (opencode 2.x); 1.x gets no flag. If the probe cannot run at all (bin does not start,
times out, exits non-zero, prints nothing) the task **fails instead of guessing**, and the error
carries the bin path, the failure kind and an escape hatch. Pin it to skip probing:
`agent-ex config set executors.opencode.compat v1` (or `v2`), or `AGENT_EX_OPENCODE_COMPAT=v1`
in `$AGENT_EX_HOME/.env` (env wins over config).

If you wrap opencode in a script of your own that only forwards `run` and does not support `--help`,
the probe cannot run and **every task fails** until you pin `compat` explicitly. That is the one case
where the default costs you a working setup. A pinned value is never checked against the installed
opencode, so know the consequences: `v1` on a 2.x install attaches to the shared server (worker env
not applied, cancel/timeout cannot kill the task, silent token burn), while `v2` on a 1.x install
exits 1. `extra_flags` containing `--server` is left alone (`--standalone` is never appended, the
two are mutually exclusive in 2.x). **Re-running `init` wipes `compat`**, so set it again afterwards.
`agent-ex doctor` checks up front that the probe can run; it never infers a version from it. Two other
checks cover what the probe cannot: it compares `bin --version` against the calibrated set, and it
replays your most recent task logs through the same event parser. The second one is the one to trust —
if a tool call carried a file path the parser could not read, doctor names the tool and the field,
because that failure is otherwise silent (the task still reports `completed`, just with fewer tool
details). Full trade-offs in §2.2 of the
[configuration guide](https://github.com/wuruofan/agent-ex/blob/main/docs/user-guide/configuration.md).

Full reference (every field, `{model:zen-free}`, the `[1m]` context-window trick, `path_dirs`,
the write whitelist):
[configuration guide](https://github.com/wuruofan/agent-ex/blob/main/docs/user-guide/configuration.md).

## Notifications

Notifications go to a Feishu (Lark) **custom bot** webhook. The tool only supports the "keyword"
security mode: **do not enable signature verification**, the tool does not send `timestamp`/`sign`
and every card would be rejected.

Verify the path with a self-test card instead of a real task report:

```bash
agent-ex doctor --send
```

| Feishu `code` | Meaning |
| :--- | :--- |
| `0` | delivered |
| `19024` | keyword mismatch: the bot's keyword and `notify.keyword` disagree |
| `19021` | signature verification failed: the bot has "加签" enabled; turn it off |
| `19001` | the webhook URL itself is invalid; copy a new one |
| `19022` | IP allow-list rejected the call |

Full walkthrough (bot setup, the security-mode matrix, every error code):
[notifications guide](https://github.com/wuruofan/agent-ex/blob/main/docs/user-guide/notifications.md).

## Troubleshooting

| Symptom | Likely cause |
| :--- | :--- |
| `agent_ex_submit` returns `error_code: "not_initialized"` | This machine never ran `init`. Run the `next_command` from the response; add `--download-opencode` if no agent CLI (claude / opencode) is installed. |
| `executor "claude" bin "…" not found or not executable` | Wrong path, or the file is not `+x`. A bare name is resolved against `process.env.PATH`. |
| Task fails with `failed to spawn runner: … ENOENT` | The directory holding `bin` has no executable. The worker's `PATH` is rebuilt from `dirname(bin)` + `path_dirs` + system dirs; `/opt/homebrew/bin` is not included unless you declare it in `path_dirs`. |
| `{env:VAR}` fails with `not found in process environment` | The key is neither in `.env` nor exported to the server process. Add it to `$AGENT_EX_HOME/.env` and restart the server. |
| Feishu sends nothing | `notify.dry_run` is still `true`; or the webhook is missing; or the bot has signature verification enabled (`code=19021`). |
| Behaviour did not change after editing code | The MCP host reuses a long-lived server process. Rebuild, then `restart`, then check `gitSha` with `version`. |
| The skill is installed but the host does not load it | Run `agent-ex skill status` to see which hosts are not linked, then `agent-ex skill install --agent <host>`. |

## Documentation

| Document | Contents |
| :--- | :--- |
| [中文版 README](https://github.com/wuruofan/agent-ex/blob/main/docs/README.zh-CN.md) | The same guide in Chinese |
| [配置详解](https://github.com/wuruofan/agent-ex/blob/main/docs/user-guide/configuration.md) | Every `config.json` field, secrets, model resolution, worker PATH |
| [飞书通知详解](https://github.com/wuruofan/agent-ex/blob/main/docs/user-guide/notifications.md) | Bot setup, security modes, error codes |
| [任务生命周期与状态机](https://github.com/wuruofan/agent-ex/blob/main/docs/user-guide/state-machine.md) | State machine, continuation, `agent-ex wait` contract |
| [init 详解](https://github.com/wuruofan/agent-ex/blob/main/docs/user-guide/init.md) | The onboarding wizard step by step |
| [AGENTS.md](https://github.com/wuruofan/agent-ex/blob/main/AGENTS.md) | Maintainer guide: hard constraints, change rules |
| [Release process](https://github.com/wuruofan/agent-ex/blob/main/docs/release.md) | npm publish, MCP Registry submission, GitHub Release |
| [CHANGELOG.md](https://github.com/wuruofan/agent-ex/blob/main/CHANGELOG.md) | Version history |

## License

MIT
