# 配置详解（agent-ex）

> 本文是 [`agent-ex-mcp`](https://www.npmjs.com/package/agent-ex-mcp) 的**深度章节**：
> `config.json` 的全部字段、密钥怎么放、模型怎么动态解析、worker 的 PATH 怎么拼。
> 只想快速跑起来的看仓库根 [README](../../README.md) 的「Configuration」一节就够。

关联实现：`src/config.ts`（**校验的唯一真相源**，`validateConfig()` 与 `doctor` 都消费它）、
`src/config-cmd.ts`（`config` / `profile` 子命令的纯函数）、
`src/agent-env.ts`（worker 子进程环境）。

---

## 1. 配置目录

配置文件放在 `AGENT_EX_HOME` 指向的目录下，文件名固定为 `config.json`：

```bash
export AGENT_EX_HOME="$HOME/.agent-ex"   # 缺省即此；也可指向任意目录
```

目录里同时会有：

| 文件 | 作用 |
| :--- | :--- |
| `config.json` | 主配置（**只含 `{env:VAR}` 占位符，零明文密钥**） |
| `.env` | 真实密钥，权限 `chmod 600`，server 启动时自动加载 |
| `tasks.db` | SQLite 任务库，**全局单库**（所有项目共用） |
| `logs/` | runner 日志（`runner-*.log` / `task_*.jsonl`），`doctor` 会扫 |
| `runtime/` | 自举的 agent CLI（`runtime/opencode/`，~174 MB）。只有「机器上一个 CLI 都没装、且你同意下载」时才会出现 |

## 2. `config.json` 结构

参考仓库根的 `config.example.json`，完整字段：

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
        // …其余 ANTHROPIC_* / CLAUDE_CODE_* 变量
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

| 字段 | 说明 |
|---|---|
| `executors.<name>.bin` | agent CLI 的位置：**绝对路径或裸命令名皆可**（见 §3）。 |
| `executors.<name>.extra_flags` | 拼到 agent 命令后的额外参数。权限开关按 executor 区分：claude 用 `--dangerously-skip-permissions`，opencode 用 `--auto`（`init` 会自动写对）。 |
| `executors.<name>.compat` | 只对 opencode 有意义：`auto`（缺省）/ `v1` / `v2`——opencode 1.x 与 2.x 的适配模式，见 §2.2。env `AGENT_EX_OPENCODE_COMPAT` 优先于它。 |
| `profiles.<name>.executor` | 引用 `executors` 里的某个 executor。 |
| `profiles.<name>.env` | 传给 agent 子进程的环境变量；支持 `{env:VAR}` 占位符（见 §5）。**opencode 一般留空**（provider 由 opencode 自己的 `auth.json`/`opencode.json` 管理）；要给某个 profile 单独指定模型，写 `OPENCODE_CONFIG_CONTENT: "{\"model\":\"provider/model\"}"`——`extra_flags` 是 executor 级，多 profile 无法用它区分模型。**不要在此写 `PATH`**（会被拒绝）；要给 worker 补 PATH 目录用 `profiles.<name>.path_dirs`（见 §4）。 |
| `profiles.<name>.path_dirs` | 插进 worker `PATH` 的额外**绝对路径目录**列表（位于 executor 的 bin 目录之后、系统目录之前）。典型用途：让 worker 用 nvm 的 `node`。 |
| `profiles.<name>.cost` | `"free"` 或 `"metered"`——这个 profile 会不会花钱。**不声明按 `metered` 处理**（fail-safe）；声明了 `"free"` 则按声明走（见 §2.1）。 |
| `notify.feishu_webhook_url` | 飞书机器人 webhook；支持 `{env:FEISHU_WEBHOOK_URL}` 占位符。 |
| `notify.dry_run` | `true`（缺省）→ 只打印通知内容不真发；`false` → 真发。 |
| `notify.keyword` | 附加在卡片末尾的「关键词」安全闸门。**缺省 = `agent-ex`**（`src/brand.ts` 的 `BRAND`，`loadConfig` 自动填入），一般无需手写。同一行还会标出这次用的 profile 与模型。详见《[飞书通知详解](notifications.md)》。 |
| `defaults.profile` | `submit` 不指定 profile 时用的默认 profile（必须在 `profiles` 中存在）。 |
| `defaults.timeout_sec` | 单轮超时（秒），超时 SIGTERM 杀掉 agent。 |

### 写入口是白名单

改配置**不要手改文件**，走这些命令（`src/config-cmd.ts` 的 `WRITABLE` + `executors.<name>.bin` + `executors.<name>.compat`）：

```bash
agent-ex config set notify.dry_run false
agent-ex config set notify.keyword my-agent
agent-ex config set defaults.timeout_sec 1800
agent-ex config set executors.claude.bin /abs/path/to/claude
agent-ex config set executors.opencode.compat v1
agent-ex profile set minimax-3 executor claude
agent-ex profile set minimax-3 path_dirs /Users/you/.nvm/versions/node/v24.14.0/bin
agent-ex profile set minimax-3 cost metered
```

`profile set` 的保留字：`executor`（换 executor）、`path_dirs`（worker PATH 目录，逗号分隔，空值清空）、
`cost`（计费档，取值 `free` / `metered`），其余 key 视为 env 变量名。

### 2.1 `profiles.<name>.cost`：计费档与派发闸门

`cost` 决定「派发到这个 profile 会不会花钱」，取值只有 `free` / `metered`：

- **不声明 ⇒ 按 `metered` 处理**（fail-safe）。
- **声明了 ⇒ 按声明走**（声明优先）。`agent-ex profile set <name> cost free` 就是声明入口。
  ⚠️ 声明只是一个词，系统**无法独立验证**它真不花钱（executor 不是 opencode，或
  `model` / `small_model` 不是 `{model:zen-free}` 占位符时）⇒ `doctor` 会报一条 warn 提示复核，
  但**不会**替你改判（改判 = 替你表态）。

**闸门拦的是「切换」，不是「收费」。** 三条判据：

| 情况 | 结果 |
|---|---|
| 目标 profile **就是**当前配置的那个（`defaults.profile`） | **放行**——用户自己的选择，收费与否都一样 |
| 目标是**免费档**（无论是不是当前默认档） | **放行**——与钱无关 |
| 目标是**别的、且会花钱的** profile | 拒绝，除非带 `allow_metered: true` |

被拒时的文案长这样（**点名当前默认档**，好判断该「让用户切默认」还是「这次带个授权」）：

```
profile "minimax-3" is not the profile currently configured (defaults.profile = "opencode-zen-free")
and it is a metered profile — using it may cost money. …
```

- 这个开关是**按次**的：429 / 额度上限 / free 池全挂 / 超时 / 失败**都不构成**同意计费，
  不能靠加这个参数把任务"救活"。
- 续跑（`continue_of`）走同一套判据（目标 = 任务行里的 profile），且**按任务行里的 executor 判成本**
  （不是 profile 的）——runner 起的是任务行的 executor。续跑时传 `profile` 无效（用任务行里那个）。
- 每次派发的有效成本会记在任务行的 `cost` 列上（`agent_ex_status` 回显，终态卡页脚标注
  `计费档` / `免费档` / `未记录`）。

> ⚠️ **配置即授权的前提**：`defaults.profile` 必须是**用户**自己定的。铁律 5（配置只读）管的就是这条
> ——agent 不得为了「让任务跑下去」改默认档。工具层无法验证配置是谁写的（它只是文件里的一个名字），
> 所以这一层的保证是「派发不会**换**到别的付费档」，不是「钱只花在你亲自选过的档上」。

**两类「确实免费却被判 metered」的形态**（结构化判定要求 `model` 与 `small_model` **都**是占位符）：

| 形态 | 为什么确实免费 | 修法 |
|---|---|---|
| 只写 `model` 占位符、**不写** `small_model` | 主模型免费；辅助模型由 opencode 自己的默认值决定 | `agent-ex profile set <name> cost free`，或把 `small_model` 也写成 `{model:zen-free}` |
| `model` 是占位符、`small_model` 是**硬编码的 free 模型 id** | 两个模型都免费 | 同上 |

### 2.2 `executors.opencode.compat`：opencode 1.x / 2.x 适配模式

opencode 2.x 的 `run` 多了一个 `--standalone`（自带私有 server，不再挂共享 service）。
agent-ex **不猜版本号，而是探能力**：opencode 任务启动前跑一次 `bin run --help`，
在合并后的 stdout + stderr 里找 `--standalone`——有就加（2.x），没有就不加（1.x）。

| 取值 | 行为 |
|---|---|
| `auto`（缺省） | 每个任务探测一次；探到 `--standalone` 才加。 |
| `v1` | **不探测**，永不追加 `--standalone`（按 1.x 对待）。 |
| `v2` | **不探测**，总是追加 `--standalone`（按 2.x 对待）。 |

优先级：env `AGENT_EX_OPENCODE_COMPAT` > config `executors.opencode.compat` > `auto`。
env / config 的非法值（`V2`、`1`、`true`、空串）**不会**被静默当 `auto`：
config 侧由校验拦下（`doctor` 报 error），env 侧让任务直接 `failed` 并列出合法值。

**探测失败 = 任务 `failed`（不重试、不猜）**。三种失败分开报：

| 失败 | 含义 | 下一步 |
|---|---|---|
| spawn 失败 | bin 根本跑不起来 | `agent-ex config set executors.opencode.bin <path>` |
| 超时（默认 5s） | bin 能起但太慢 | 调大 `AGENT_EX_OPENCODE_PROBE_TIMEOUT_MS` |
| 非 0 退出 / 输出为空 | 跑起来了但不认 `run --help`（典型：只转发 `run` 的 wrapper 脚本） | 显式指定跳过探测（见下） |

逃生口令（两条等价）：

```bash
# 写进 $AGENT_EX_HOME/.env（runner 侧可见）
AGENT_EX_OPENCODE_COMPAT=v1
# 或持久化到 config
agent-ex config set executors.opencode.compat v1
```

⚠️ **显式值是你自己的选择，agent-ex 不做版本冲突告警**（要报冲突就得探测，而探测一旦失败
逃生舱就不存在了）。后果必须知道：

- `v1` 装在 **2.x** 上：不加 `--standalone` ⇒ 挂共享 server ⇒ **worker env 不生效、
  cancel / timeout 杀不掉任务**（静默烧 token，最危险的方向）。
- `v2` 装在 **1.x** 上：1.x 不认这个 flag ⇒ `exit 1`，任务响亮失败（错误文案自带
  `--standalone` 上下文；完整 CLI 原文在任务日志里）。

其它三条行为边界：

- `extra_flags` 里已经有 `--server` 时**不会**追加 `--standalone`（2.x 实测两者互斥），
  按你指定的 server 跑，任务日志里留一条 `compat_server_override` 事件。
- 你手写在 `extra_flags` 里的 `--standalone` 会被剔除后再按决策最多追加一次
  （`v1` 下必须剔除，否则 1.x 必然 exit 1）。
- **重跑 `agent-ex init` 会清掉 `compat`**（init 是全量覆盖式），需要重新 `config set`。

**2.x 的失败可见性和 1.x 不同**（已知残留风险，不是已经解决的）：2.x 内建退避（11 次、约 86 秒）
之后才吐出终态的 `type:"error"`，所以「失败多久可见」在 2.x 上是 86 秒起；外部日志错误通道在 2.x 上
**有意不适配**（已采样的失败都走 stdout），因此若某类失败（例如真实配额耗尽）不写 stdout，就只能靠
600 秒首步看门狗或任务超时兜底。

`agent-ex doctor` 会前置检查「探测能不能跑」：bin 不响应 `run --help` 时报 error
（任务会全部失败 + 逃生口令）；探测正常时**不推断版本**（只说探测可用）。

**版本校准与日志漂移审计**是另外两条独立检查，因为它们回答的问题不同：

| 检查 | 回答的问题 | 什么时候有数据 |
| :--- | :--- | :--- |
| `bin --version` 与已实测清单比对 | 这个版本的事件流我们验过没有？ | 装上就能判 |
| 回放最近的任务日志（默认 20 个） | 解析器**现在**真的漏了东西没有？ | 跑过任务才有 |

前者只是提示：清单（`src/opencode-runtime.ts` 的 `OPENCODE_CALIBRATED`）外的版本**一般也能跑**，
但未认识的事件会被静默丢弃——任务照样 `completed`，只是报告里少了工具明细。所以真正的判据是后者：
doctor 拿生产用的同一个 `parseEvent` 回放日志，若某次工具调用明明带了绝对路径、解析器却没取到，
会点名「哪个工具、哪个字段名」，例如 `tool "edit" passed a path in "target"`。**这条 warn 是实证，
值得处理**；版本那条 warn 只是「没实测过」。

两者都只报告、不拦截。日志审计只认「参数里有绝对路径但我们没读」这一种漂移（字段改名是最典型的
形态，1.x 的 `filePath` → 2.x 的 `input.path` 就是这么坏的）；纯文本格式变化、事件类型改名抓不到。

## 3. `executors.<name>.bin`：绝对路径或裸命令名皆可

`runner` 拉起 agent 时会显式构造子进程环境，其 `PATH` 以 **`dirname(解析后的 bin)` + 系统目录** 组成
（`src/agent-env.ts`）。`bin` 支持两种写法：

- **裸命令名** `"claude"`：运行时按 `process.env.PATH` 解析成绝对路径（与启动期 `validate()` 行为一致），
  `dirname` 取解析结果目录。最省事，推荐。
- **绝对路径** `/abs/path/claude`：直接用，适合多版本 / 非标准安装。

想确认 claude 会被解析到哪：

```bash
which claude        # → /Users/you/.nvm/versions/node/v24.18.0/bin/claude
which opencode      # → /usr/local/bin/opencode
```

> 早期版本要求必须写绝对路径；现已支持裸名自动解析，无需再硬编码 nvm 路径。

### 3.1 自举的 opencode（`runtime/opencode/`）

机器上 `claude` 与 `opencode` **都没有**时，`init` 可以下载一份 opencode 到
`$AGENT_EX_HOME/runtime/opencode/`，并把 `executors.opencode.bin` 写成它的**绝对路径**：

```bash
$AGENT_EX_HOME/runtime/opencode/node_modules/.bin/opencode
$AGENT_EX_HOME/runtime/opencode/.version        # 装成功后写入的实际版本号
```

| 事实 | 值 |
| :--- | :--- |
| 体积 | ~174 MB（`npm install` 时的 postinstall 会拉平台二进制） |
| 版本 | **与当前 agent-ex 版本对应**（`src/opencode-runtime.ts` 的 `OPENCODE_VERSION`），不是 `@latest` |
| 许可 / 来源 | MIT，npm 官方包 `opencode-ai`（默认走 `registry.npmmirror.com`，失败回落官方源） |
| 换回自己装的 | `agent-ex config set executors.opencode.bin /usr/local/bin/opencode`，然后可以删掉 `runtime/` |

为什么版本要跟着 agent-ex 走：`opencode run --format json` 的事件 schema 是按具体版本校准的
（`src/executors/opencode.ts`），遇到不认识的事件 `parseEvent` 只返回 `null` —— 降级不报错，
表现是**任务报告静默缺工具明细**。自举是唯一由我们控制的安装路径，就该保证装出来的组合一定校准过。

`doctor` 会静态比对 `runtime/opencode/.version` 与本版期望值（**不起子进程**）：缺失 / 不匹配时
给你一条 warn 和可直接执行的重装命令。上游修复要等 agent-ex 发版——那时改一个常量即可。

## 4. `profiles.<name>.path_dirs`：给 worker 补 PATH 目录

worker 的 `PATH` 由 `buildAgentEnv` 自建：
`dirname(executor bin)` → `path_dirs` → 系统目录（`/usr/bin:/bin:/usr/sbin:/sbin`），
**不读** `process.env.PATH`。要让 worker 用 nvm 的 `node` 而不是 homebrew 的，就声明额外目录
（绝对路径，逗号分隔）：

```bash
agent-ex profile set minimax-3 path_dirs /Users/you/.nvm/versions/node/v24.14.0/bin,/Users/you/.bun/bin
# 声明「不要额外目录」：写成空数组 []（不是删掉字段）
agent-ex profile set minimax-3 path_dirs ""
```

- 只在**该 profile** 里生效；executor 自己的 bin 目录恒排第一，不会被挤掉。
- `[]` 与「字段不存在」是**两种状态**，对应的文件形状也不同：
  - `"path_dirs": []` —— 你明确表态过：worker 只要 bin 目录 + 系统目录。`doctor` 不再提示补全。
  - 没有 `path_dirs` —— 从未配过（从旧版本升级上来的 config 就是这个形状）。`doctor` 在
    worker PATH 下真跑不动这些命令时会提示补全。
  - 两者不能靠删键合并：字段一旦被删掉，文件里再没有任何痕迹能区分「你主动清空」与「从没配过」。
- **从旧版本升级上来的 config 没有这个字段**：`agent-ex doctor` 会检查你 shell 里的
  node/npm/bun/git，凡是 **worker 自己的 PATH 解析不到**的都会报成一条 warn，并给出可执行的
  `agent-ex profile set <profile> path_dirs …` 补全命令（已有目录保留在前，缺的追加在后）。
  判据是「能不能跑」而不是「目录有没有被收录」：同一命令常有多个提供者（nvm 与 WorkBuddy 各装一份
  node），worker 能解析到任一份就不算缺口——何况 `doctor` 探测的是**调用它的那个进程**的 PATH，
  同一个配置在不同宿主下拉起的 doctor 看到的目录并不相同。
  doctor 只报不写——写盘会覆盖你手写的配置，而它无法判断那份配置是不是你有意为之。
- **工具链换了版本，`path_dirs` 不会自动跟着变**：上面这条判据只回答「worker 跑不跑得动」，
  不回答「跑的是不是你**现在**用的那一份」。`nvm use 24` 之后 worker 仍在跑 `path_dirs` 里钉着的
  v22——对 doctor 来说「worker 跑得动」就算合格，所以它不会报。换版本后自己更新一次：
  ```bash
  agent-ex profile set minimax-3 path_dirs /Users/you/.nvm/versions/node/v24.14.0/bin
  ```
- `agent-ex init` 会自动探测本机的 node/npm/bun/git 所在目录并预填该字段（各人的装法不同，不必手抄路径）；
  仍可用 `agent-ex profile set` 手工增删。
- 每项必须是绝对路径、非空、不重复；不合法时加载/`doctor` 会报出，`profile set` 当场拒绝。
- **不要**改成 profile env 里的 `PATH`：`profile set` 会拒绝（那是 worker 的启动面，等价于任意代码执行）。

> 同理，`profile env` 里也禁止写 `NODE_OPTIONS` / `PATH` / `LD_*` / `DYLD_*`——
> 它们是 worker 进程的启动/加载面，等价于任意代码执行。受控的 PATH 来源只有 `profile.path_dirs`。

## 5. 密钥：config 占位符 + `.env` 真实值

`env` 与 `feishu_webhook_url` 里写成 `"{env:VAR_NAME}"` 形式的值，会在**任务运行时**（runner 进程）
从环境变量替换。**config.json 永远不写真实密钥**，真实值放在 `$AGENT_EX_HOME/.env`：

```bash
# $AGENT_EX_HOME/.env（示例；init 命令会自动生成，chmod 600）
MINIMAX_API_KEY=sk-xxxx
FEISHU_WEBHOOK_URL=https://open.feishu.cn/open-apis/bot/v2/hook/xxxx
```

- **server 启动时自动加载 `.env`** 灌进 `process.env`（`src/env-file.ts`；只补缺失，不覆盖真实环境变量），
  runner 是 server 的 detached 子进程，自动继承——所以**密钥不用写进 MCP 注册的 `env` 字段**。
- 占位符在运行时缺失 → 加载/解析直接报错（避免明文密钥意外落盘）。
- 想让 `.env` 生效，重启 server 进程即可。

## 6. 免费模型动态解析：`{model:zen-free}`

opencode zen 的 free 模型集会**轮换**（`mimo-v2.5-free` → `mimo-v2.6-flash-free` 已发生过，
`glm-4.7-free` 曾整体消失、后来又以 `glm-5.3-flash-free` 回来），硬编码模型名很快就会失效。
把 `{model:zen-free}` 写进 profile 的 env，即可在**每次 spawn 前**动态解析出当前可用的 free 模型：

```jsonc
{
  "profiles": {
    "opencode-zen-free": {
      "executor": "opencode",
      "env": {
        "OPENCODE_CONFIG_CONTENT": "{\"model\":\"{model:zen-free}\",\"small_model\":\"{model:zen-free}\"}",
        "ZEN_FREE_PREFER": "deepseek,glm,mimo"   // 可选：家族前缀软偏好，逗号分隔、按序匹配
      }
    }
  }
}
```

- **事实来源 = spawn 时的实时清单**（`https://opencode.ai/zen/v1/models`，免鉴权），
  因此配置里**零硬引用**模型名。
- `ZEN_FREE_PREFER` 只是「口味」：前缀过期不会导致失败，只会退化为「不挑食」（按 id 稳定排序取第一个可用的 `-free` 模型）。
- 清单拉取失败 → 退回内置回退常量，**绝不阻塞任务启动**。
- free 模型撞限流会 429；配合重试机制，已撞限的模型会被加入排除集，下一次尝试自动路由到另一个 free 模型。
- 非 zen profile 走零成本旁路（env 原样透传，不发任何请求）。

> 为何不做「报错后换模」自愈：模型下线时 opencode 报的
> `UnknownError: "Unexpected server error..."`（且 exit=0）与真实服务端故障无法区分，
> 所以坚持 **spawn 前主动解析**，不做错误驱动的猜测。

## 7. 上下文压缩：`[1m]` + `AUTO_COMPACT_WINDOW` + `PCT_OVERRIDE`

worker 的上下文占用到阈值就会触发自动压缩（摘要掉早期对话）。**这三个变量必须成套设置**，
否则达不到预期，甚至会适得其反。

claude-code 对**未知模型**（如 MiniMax / DeepSeek 等第三方模型）会回落到 **200k** 窗口兜底，
此时 `AUTO_COMPACT_WINDOW` 设多大都会被 `Math.min` 压回 200k，形同虚设。加 `[1m]` 后缀才能拿到 1M 窗口：

| 变量 | 作用 | 缺了会怎样 |
|---|---|---|
| `ANTHROPIC_MODEL` 带 `[1m]` | 窗口 200k → **1M** | 窗口恒为 200k，下面的 window 失效 |
| `CLAUDE_CODE_AUTO_COMPACT_WINDOW` | 压缩**工作窗口**（绝对值） | 阈值涨到 967k，逼近服务端上限，易撞顶失败 |
| `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` | 在工作窗口上的**百分比** | 退回内置默认（约 92%），压缩来得太晚 |

阈值的计算方式（claude-code v2.1.x）：

```
window  = min(模型窗口, max(100k, AUTO_COMPACT_WINDOW))
阈值    = min(window − 20000 − 13000, (window − 20000) × PCT%)
```

以 `AUTO_COMPACT_WINDOW=512000` + `PCT=90` 为例：`window=512000` → 阈值 ≈ **442,800 tokens**。

| PCT | 512k 窗口下的阈值 |
|---|---|
| 70 | 344,400 |
| 80 | 393,600 |
| 90 | 442,800 |
| 不设 | 479,000 |

> **注意**：`~/.claude/settings.json` 的 `env` 块也会注入这些变量。agent-ex 传了 `HOME` 给子进程，
> claude 会自行读取该文件——**若那里设了同名 key，agent-ex 的 `profiles.<name>.env` 优先级更高**
> （仅当该 key 已在 profile 中显式设置）。想完全由 agent-ex 单点控制，就把两个变量都写进 profile env。

**验证是否真的生效**：看任务日志 `result` 事件的 `modelUsage.<model>.contextWindow`——
它反映模型窗口（带 `[1m]` 应为 `1000000`）；而**压缩工作窗口**不体现在该字段，
要看日志里是否出现 `ran out of context`。

## 8. 排错：配置加载失败

| 症状 | 原因 / 处置 |
| :--- | :--- |
| `{env:VAR}` 报错 `not found in process environment` | 对应密钥不在 `.env` 里，也没 `export` 到 server 进程环境。加到 `$AGENT_EX_HOME/.env` 后重启 server。 |
| `executor "claude" bin "…" not found or not executable` | `bin` 路径不对或没 `+x`。写裸命令名时按 `process.env.PATH` 解析，解析不到就写绝对路径。 |
| 任务 `failed`，`error: failed to spawn runner: … ENOENT` | 多因 `bin` 指向的位置下没有可执行文件。注意 worker 子进程的 `PATH` 只由 `dirname(bin)` + `path_dirs` + 系统目录组成，`/opt/homebrew/bin` 等不在其中——裸名建议先 `which` 确认解析结果。 |
| `profile env` 里写 `PATH` / `NODE_OPTIONS` 被拒 | 设计如此：那是 worker 的启动/加载面。改用 `path_dirs`。 |
| 任务 `failed`，`error: opencode compat probe …` | `bin run --help` 探不出来（spawn 失败 / 超时 / 非 0 退出 / 空输出）。wrapper 脚本只转发 `run` 时用 `agent-ex config set executors.opencode.compat v1`（或 `v2`）跳过探测；详见 §2.2。 |

体检命令：`agent-ex doctor`（只读）、`agent-ex config list`（看现状）。
