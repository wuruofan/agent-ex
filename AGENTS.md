# AGENTS.md

把 AI 编程 Agent（Claude Code / OpenCode）当作**外部执行者**来协作的 MCP Server：派发后台任务、让外部 agent 独立出方案、相互 review。

## 硬约束（改代码前必读）

1. **init 的用户可见输出必须全英文。** `tests/init.test.ts` 扫 `src/init.ts` 里所有 `console.log/error`、`ask()`、`rl.question()` 行，出现中文就红。代码注释可以是中文。
2. **`config` / `profile` 的写入口是白名单**（`src/config-cmd.ts` 的 `WRITABLE` + `executors.<name>.bin` + `executors.<name>.compat`；`profile set` 的保留字是 `executor` / `path_dirs` / `cost`，其余 key 当 env 变量名）。不要加通用点路径写入。
3. **profile env 禁写 `NODE_OPTIONS` / `PATH` / `LD_*` / `DYLD_*`**——它们是 worker 的启动/加载面（等价于任意代码执行）。受控 PATH 只来自 `profile.path_dirs`（绝对目录列表，只能走 `profile set`）。
4. **`{model:zen-free}` 不能被换成硬编码模型名**（`setProfileValue` 会拦）：free 模型集会轮换，配置里必须零硬引用。
5. **`init` 是全量覆盖式**：重跑会重写 `config.json`、丢掉其它 profile 与 `dry_run`。改单个字段一律走 `config set` / `profile set`。
6. **校验只有一个真相源**：`collectConfigIssues()` 同时被 `validateConfig()` 和 `doctor` 消费，别在 doctor 里另写一套。
7. **`server.ts` 顶层 import 必须「每个分支都用且便宜」**：目前只留 `env-file` / `brand` / `ansi` / `marks`；MCP SDK、zod、`submit/status/cancel/doctor/wait` 全在分支里动态 import。原因：① 启动税——MCP SDK 拖进几百个模块，`agent-ex wait` 每次白付（实测 6s → 0.9s）；② SQLite 噪音——静态 import `store` 会让 `init` 也加载 SQLite，实验性警告异步插进交互提示符。
8. **worker 环境不继承 shell**：`buildAgentEnv()` 只给 `HOME` / `TMPDIR` / `PATH` + profile env（`{env:VAR}` 在此解析），PATH 完全自建、不读 `process.env.PATH`。注意 `HOME` 会传 ⇒ `~/.claude/settings.json` 里的 env 对 worker 仍生效；`profile.path_dirs` 是 worker PATH 的唯一受控来源（插在 executor bin 之后、系统目录之前）。

## Setup & test

- Install deps: `npm install`
- Build: `npm run build`（`tsc` → `dist/`，附带生成 `dist/build-meta.json`）
- 单元 + 集成：`npm test`（Vitest，含 integration）· 单独跑集成 `npm run test:integration` · 类型检查 `npm run typecheck`
- 冒烟：`node scripts/smoke-stdio.mjs [server.js 路径]`（默认本仓库 `dist/`）——断言 6 个生产工具齐全、TEST ONLY 工具未暴露
- 跨版本契约（L2）：`npm run contract:opencode -- <1.x-bin> <2.x-bin>`（先 `npm run build`）——
  拿**真** opencode 二进制验「probeCompat 判 v1/v2 → buildResolvedArgv 带不带 `--standalone` → doctor 在 auto/pin 两态下各自的行为」，
  外加一个「bin 起不来时 doctor 必须报 error」的负控。**别塞进 `npm test`**：单元/集成的前提是不需要真 CLI
- CI：`.github/workflows/ci.yml` —— 两个 job：`linux`（L1，`ubuntu-latest` / node 24，Install → Build → Test → Smoke）
  与 `opencode-contract`（L2，装 `opencode-ai` 1.19.6 + `@opencode/cli` 2.4.4 后跑上面的脚本）。
  **别在没有 `dist/` 的机器上只跑 `npm test`**：集成测试找不到 `dist/runner.js` 会整组 `describe.skip`，
  结果是「绿但什么都没验」。workflow 里 Build 必须在 Test 之前，顺序别调
- 开发模式：`npm run server`（`tsx src/server.ts`）· `npm run init`（`tsx src/init.ts`）
- 装 dispatch skill（可选）: `./scripts/install-skill.sh`
- 新增行为一律补测试，参考同目录 `*.test.ts` 写法；提交前全绿

## Project layout

- `src/` — 全部源码
  - `server.ts` — MCP server 入口 + 子命令分派（`init` / `doctor` / `config` / `profile` / `wait`）
  - `runner.ts` · `spawn-runner.ts` — detached runner、进程树
  - `store.ts` — SQLite 状态机（`node:sqlite`）
  - `wait.ts` — 阻塞等待（只读打开 / 副本降级 / 预算推导）+ stdout 契约
  - `report.ts` — 从 runner 日志提取最终报告（复用 executor 的 `parseEvent`）
  - `tools/` — MCP 工具（submit / status / cancel / version / restart / doctor）
  - `executors/` — agent CLI 适配（claude / opencode）
  - `config.ts` — 配置校验的**单一真相源**（`collectConfigIssues`）
  - `config-cmd.ts` — `config` / `profile` 子命令的纯函数
  - `init.ts` — 交互式向导 · `doctor.ts` — 体检 · `zen-free.ts` — zen 免费模型动态解析
  - `bootstrap.ts` — 下载 opencode 到 `$AGENT_EX_HOME/runtime/`（**只允许动态 import**，持有 `child_process`；守卫见 `tests/bootstrap.test.ts`）
  - `opencode-runtime.ts` — 自举的版本常量（`OPENCODE_VERSION` / `OPENCODE_CALIBRATED`）、安装路径、读版本戳（零 `child_process`，doctor 静态依赖它）
  - `opencode-compat.ts` — opencode 1.x/2.x 的**能力探测**层（跑 `bin run --help` 找 `--standalone`；持 `child_process`，**只允许动态 import**：runner 的任务分支、doctor 的体检分支。纯函数与 argv 落点在 `executors/opencode.ts`，别混）
  - `opencode-audit.ts` — 从**历史任务日志**里找事件格式漂移的实证（回放 `parseEvent`：工具调用带了绝对路径却没解析出来 ⇒ 报工具名 + 字段名）。纯文本、零 `child_process`（只有 fs 遍历），doctor 静态消费；误报面（`bash`/`shell` 的 `workdir`、相对路径）由 `tests/opencode-audit.test.ts` 钉住
  - `pkg-version.ts` — `packageVersion()`：所有「让用户照抄 `npx agent-ex-mcp@X …`」处的**唯一**版本来源（`submit` 的 `next_command` 与 `init` 打印的安装命令共用；别写 `@latest`）
- `tests/` — Vitest；`integration.test.ts` 真起 runner 跑完整生命周期
- `scripts/` — 构建、冒烟与跨版本契约脚本（`contract-opencode.mjs` = L2，见 Setup & test）
- `.github/workflows/ci.yml` — 唯一的持续验证面（Linux）。本机是 macOS，没有它就只有「单机验证」
- `docs/` — 文档（分工见「落点地图」）
- `skills/agent-ex-dispatch/` — dispatch skill（**随 npm 包分发**；开发时用 `./scripts/install-skill.sh` 软链）
- `connector/` — WorkBuddy Connector 市场上架包（meta / mcp.json / icon / skill 软链；**不进 npm 包**）。**已停更**：个体主体无法创建连接器资产，因此**不随发版同步版本号、也不在发版流程里**；将来拿到企业主体要提交时，按 [`docs/connector-status.md`](docs/connector-status.md) 的「复原」一节重新对齐版本号并打包

## 落点地图（别把东西写错地方）

规则：**同一条事实只写一处**，另一处给链接。

### 文档落点（写新内容时）

| 文件 | 写什么 |
| :--- | :--- |
| [`README.md`](README.md) | 怎么**用**（安装 / 配置 / 命令 / MCP 工具 / 排错）。**英文**，npm 页面与 GitHub 共用这一份 |
| [`docs/README.zh-CN.md`](docs/README.zh-CN.md) | README 中文版，章节一一对应 |
| [`docs/user-guide/`](docs/user-guide/) | 用户手册深度章节（config 全字段 / 飞书通知 / 状态机与 wait 契约 / init 流程） |
| [`docs/release.md`](docs/release.md) | 发版流程（npm 发布 / MCP Registry 收录 / GitHub Release / 核验 / 排错 / 凭据） |
| [`docs/connector-status.md`](docs/connector-status.md) | WorkBuddy 连接器：为何未提交（个人主体限制）、包侧自查结果、复原步骤、打包命令 |
| [`CHANGELOG.md`](CHANGELOG.md) | 版本历史（每个版本号只发布一次；同时是 GitHub Release 正文） |
| **AGENTS.md**（本文件） | 怎么**改**：硬约束、连带改动、测试流程 |
| `docs/specs/` `docs/reviews/` `docs/plans/` `docs/designs/` | 深层设计与归因（「当初为什么这么定」） |
| [`docs/research/`](docs/research/) | 外部依赖 / 上游版本升级的调研与影响分析（实测证据 + 兼容方案；结论成熟后再上升为 spec / plan） |

- **npm 包页面的 README = 仓库根 `README.md`，逐字节相同** ⇒ 想改 npm 页面就改它。
- npm 按项目根的目录顺序 glob `{README,README.*}` 取 README（不按文件名排序）⇒ 项目根**只能有一个** README，中文版放 `docs/`。

### 产物落点（打包 / 上传时）

| 目录 | 放什么 |
| :--- | :--- |
| `dist/` | **只有 tsc 的编译产物**。它也在 `package.json` 的 `files` 白名单里 ⇒ 任何 tarball / zip 放进去都会被打进下一个 npm 包（实测 99 文件 / 653.9 kB vs 正常的 91 文件 / 260.8 kB）。`tests/connector-package.test.ts`「发布产物落点」钉住 |
| `artifacts/` | 发布与上传用的包：`artifacts/agent-ex-mcp-<v>.tgz`。已 gitignore；命令见 [`docs/release.md`](docs/release.md) ⑥。连接器 zip（`artifacts/workbuddy/`）只在企业主体复原提交时产生，见 [`docs/connector-status.md`](docs/connector-status.md) §3 |

### 改动连带（改已有内容时）

| 你改了 | 还要同步 |
| :--- | :--- |
| MCP 工具（增/删/改名） | `tests/server-tools.test.ts` 的 6 工具断言、`scripts/smoke-stdio.mjs` 的 `PRODUCTION_TOOLS`、README×2 的「MCP tools」表 |
| CLI 子命令 | `src/server.ts` 的 `USAGE`、`src/cli.ts` 的 usage、README×2 的「CLI commands」表 |
| 内置 profile / `ZEN_FREE_PREFER` | `src/config-cmd.ts` 的 `BUILTIN_PROFILES`、`config.example.json` |
| `OPENCODE_VERSION`（`src/opencode-runtime.ts`） | 先按该文件头注释的 bump 三步做实测（跑一次 `--format json`、存 fixture、把新版本加进 `OPENCODE_CALIBRATED`），再改常量；`tests/bootstrap.test.ts` 钉住「`CALIBRATED` 必含 `VERSION`」与「安装命令里不能出现 `@latest`」 |
| `init` 的交互分支 / flags | `tests/init-e2e.test.ts` 的答案序列（新问题会让后续答案整体前移）、`src/server.ts` 的 `USAGE`、README×2 的 init 说明 |
| profile 的 `cost` 字段 | `config.example.json` 的每个 profile、`docs/user-guide/configuration.md` 字段表、README×2 配置字段表 |
| `executors.<name>.compat`（opencode 适配模式） | `config.example.json`、`docs/user-guide/configuration.md` §2.2、README×2 配置字段表、`src/cli.ts` 与 `src/config-cmd.ts` 的白名单文案（`executors.<name>.compat` 逐字出现）、`docs/specs/2026-12-03-opencode-version-detection.md` §4（API 形态） |
| 品牌名（`BRAND`） | `config.example.json`、README（`tests/config.test.ts` 钉住——README 里必须出现 `"keyword": "agent-ex"`） |
| MCP Registry 元数据 | `server.json` 的两个 `version` 与 `package.json` 同版本、`name` 与 `mcpName` 逐字一致、`packages[0].identifier` 是 npm 包名；发版时手动 bump 并走 Registry 收录（见 [`docs/release.md`](docs/release.md)）；`tests/config.test.ts` 钉住 |
| 版本号 bump | **不含 `connector/`**：上架包已停更（个体主体无法提交），`tests/connector-package.test.ts` 也不再要求它与 `package.json` 同版本。将来要提交时按 [`docs/connector-status.md`](docs/connector-status.md) §3② 重新对齐 |
| 用户可见文案 | README 对应章节 + `docs/README.zh-CN.md` 对应章节 + `docs/user-guide/` 相关篇 |
| README（英文） | 中文版章节一一对应；深度内容只写 `docs/user-guide/`，README 只给摘要 + 链接 |
| 宿主表（`src/skill.ts` 的 `SKILL_HOSTS`） | README×2 的宿主名、`src/skill-cmd.ts` 的 `USAGE`（自动生成，别手抄）。目录与「在场判据」对着 `npx skills`（vercel-labs/skills）核，别凭印象写 |

## PR & commit conventions

- 分支从 `main` 切，不直接推 `main`
- Conventional Commits（`feat:` / `fix:` / `docs:` / `refactor:` / `chore(release):`），英文正文；**不加** AI trailer
- 推 `main` 前确认工作区干净、`npm test` 全绿

## Security

- **密钥零落盘**：`config.json` 只放 `{env:VAR}` 占位符，真实密钥在 `$AGENT_EX_HOME/.env`（chmod 600，不进 git）
- worker 以「跳过权限确认」运行（claude `--dangerously-skip-permissions` / opencode `--auto`）——改默认权限前先想清楚
- **不要把 npm token / API key 贴进代码、文档、issue、聊天**；凭据只写 `~/.npmrc` 或 CI secret，npm token 一律本机创建

## 安装（从源码）

```bash
git clone https://github.com/wuruofan/agent-ex && cd agent-ex
npm install && npm run build    # tsc → dist/
npm run init                    # 开发模式跑 init（tsx）
./scripts/install-skill.sh      # 可选：装 dispatch skill
```

## 发布

完整发版流程见 **[`docs/release.md`](docs/release.md)**（npm → MCP Registry → GitHub Release，含核验、排错、凭据选择）。

改代码时必须记住的发布期不变量：

- `npm version` **不碰** `server.json`：它的两个 `version` 要手动同步到与 `package.json` 相同，`name` 与 `package.json` 的 `mcpName` 逐字一致。
- **tag 之后不能再有 commit**：打包与发布用的都是当前工作区，再提交会让 tag 指向比发布物旧的树。
- **MCP Registry 顺序不能反**：Registry 会去 npm 拉**已发布**的包读 `mcpName`，必须先 `npm publish`。
- Registry 版本发布后**不可改**：清单改了只能发新版本号；撤下用 `mcp-publisher status --status deprecated …`。
- 新增需要进包的顶层文件 → 同步 `package.json` 的 `files` 白名单。
