# 发版流程（agent-ex-mcp）

> 维护者文档。`AGENTS.md` 只留发布期不变量与指针，**具体命令以本文为准**。
> 链路顺序固定：**npm → MCP Registry → GitHub Release**。

包名 `agent-ex-mcp`，MIT。

## 0. 前置：版本号与元数据

| 字段 | 值 | 说明 |
| :--- | :--- | :--- |
| `name` | `agent-ex-mcp` | 带 `-mcp` 规避包名相似度保护（`agent-ex` 撞已占用的 `agentex`） |
| `bin` | `agent-ex` → `dist/server.js` | 命令名不带 `-mcp` |
| `files` | `dist` / `skills/agent-ex-dispatch` / `config.example.json` / `server.json` / `README.md` | 源码、`tests/`、`docs/` 不进包 |
| `publishConfig.registry` | `https://registry.npmjs.org` | 锁定官方源 |
| `prepublishOnly` | `build` + `test` | 测试红则发布中止 |
| `engines.node` | `>=22.5` | 依赖 `node:sqlite` |

Registry 元数据有**三份副本**，必须同步（`tests/config.test.ts` 会钉住）：

- `server.json` 顶层 `version` = `server.json` 的 `packages[0].version` = `package.json` 的 `version`
- `server.json` 的 `name` = `package.json` 的 `mcpName`（逐字）
- `server.json` 的 `packages[0].identifier` = npm 包名 `agent-ex-mcp`

⚠️ `npm version` **不碰** `server.json`：两个 `version` 要手动同步（Registry 同版本不可重发，漏改会让 ⑩ 失败；`tests/config.test.ts` 会在测试阶段先拦）。

⚠️ 新增需要进包的顶层文件 → 同步 `package.json` 的 `files` 白名单。

## 1. 主流程

下面命令里的 `$V` 是本次版本号（如 `0.6.0`），先赋值：

```bash
V=X.Y.Z     # ← 改成实际版本号，下面全用它
```

**① 认证**（每台机器一次）→ **② 验证**

```bash
npm login --registry https://registry.npmjs.org
npm whoami --registry https://registry.npmjs.org     # 打不出用户名就别往下走
```

**③ 写 CHANGELOG + 改版本号**

`CHANGELOG.md` 顶部加 `## X.Y.Z（YYYY-MM-DD）`：一句概括 + 要点列表。**只写用户可见的变化与迁移动作**（每条一到两行）；归因与实测细节放 `docs/designs/`，别塞进来。

```bash
npm version "$V" --no-git-tag-version    # 改 package.json 与 package-lock.json
```

⚠️ `npm version` 不碰 `server.json`（见 §0），手动同步两个 `version`。

**④ 提交 + 推送 + 打 tag**（CHANGELOG 与版本号必须在同一次提交里）

```bash
git add -A && git commit -m "chore(release): $V" && git push origin main
git tag -a "v$V" -m "$V" && git push origin "v$V"
```

> ⚠️ **之后不能再有 commit**：tag 打在 release commit 上，⑤⑥ 打包与 ⑧ 发布用的都是当前工作区 ⇒ 再提交会让 tag 指向比发布物旧的树。要改就在 ④ 之前改。

**⑤ 构建 + 全量测试**（别让发布当试验田）

```bash
npm run build && npm test
```

**⑥ 打包 → ⑦ 装进干净目录再测一次（不能省）**

> **产物统一落 `artifacts/`**（已在 `.gitignore` 里）。tarball、连接器 zip、任何供人工上传的包都不要留在仓库根目录。
>
> ⚠️ **不要放 `dist/`**：`dist/` 是 tsc 的输出目录，又在 `package.json` 的 `files` 白名单里 ⇒ 放进去会被
> **打进下一个 npm 包**（实测：`dist/` 里多一个 0.7.0 的 tarball + 一个连接器 zip，`npm pack` 从
> 91 文件 / 260.8 kB 变成 99 文件 / 653.9 kB，且包里带着上一版的 tarball）。

```bash
mkdir -p artifacts                        # npm pack 不会自己建目录（干净 clone 上会 ENOENT）
npm pack --pack-destination artifacts     # → artifacts/agent-ex-mcp-$V.tgz
REPO=$(pwd); D=$(mktemp -d)
( cd "$D" && npm init -y && npm install "$REPO/artifacts/agent-ex-mcp-$V.tgz" \
  && ./node_modules/.bin/agent-ex --help \
  && node "$REPO/scripts/smoke-stdio.mjs" "$D/node_modules/agent-ex-mcp/dist/server.js" )
```

> **仓库里能跑 ≠ 包里能跑**：0.1.0 就是漏了这步——CLI 层没进包，其余子命令被静默吞成 MCP server。子 shell 是有意的，别改变当前工作目录。
> 探针用 `--help`，**不要用 `--version`**：这个 CLI 没有 `--version`，传错会落进「无子命令 = 起 MCP server」分支，看起来像挂住。

**⑧ 发布**

```bash
npm publish "artifacts/agent-ex-mcp-$V.tgz" --access public --registry https://registry.npmjs.org
```

> `registry.npmmirror.com`（淘宝镜像）只读，不支持 publish，会报 `ENEEDAUTH`。

**⑨ 核验**

```bash
npm view agent-ex-mcp versions --registry https://registry.npmjs.org --prefer-online   # 必须带 --prefer-online
curl -sS -o "/tmp/reg.tgz" "https://registry.npmjs.org/agent-ex-mcp/-/agent-ex-mcp-$V.tgz"
shasum -a 1 /tmp/reg.tgz && cmp /tmp/reg.tgz "./artifacts/agent-ex-mcp-$V.tgz"        # 应与 registry 上那条一致（npm view agent-ex-mcp@$V dist.shasum）
```

**⑩ 发布到 MCP Registry**（`registry.modelcontextprotocol.io`，只存元数据）

> **顺序不能反**：Registry 会去 npm 拉**已发布**的包读 `mcpName`，与 `server.json.name` 逐字比对 ⇒ 必须先完成 ⑧。0.5.1 及以前没有 `mcpName`，过不了这关。

```bash
mcp-publisher validate server.json      # 不需要登录，但要联网拉 schema
mcp-publisher login github              # device flow，只能授权个人命名空间 io.github.wuruofan/*
mcp-publisher publish server.json
curl -sS "https://registry.modelcontextprotocol.io/v0.1/servers?search=io.github.wuruofan/agent-ex"
```

> 版本发布后**不可改**；撤下用 `mcp-publisher status --status deprecated --message "…" io.github.wuruofan/agent-ex "$V"`（`--status` flag 在位置参数前）。清单改了只能发新版本号。

**⑪ 从 registry 装回来冒烟**

```bash
REPO=$(pwd); D=$(mktemp -d)
( cd "$D" && npm init -y \
  && npm install "agent-ex-mcp@$V" --registry https://registry.npmjs.org --prefer-online \
  && node "$REPO/scripts/smoke-stdio.mjs" "$D/node_modules/agent-ex-mcp/dist/server.js" )
```

**⑫ 发 GitHub Release**（全绿之后；失败可安全重试）

```bash
node scripts/release-notes.mjs "$V" > /tmp/release-notes.md   # 从 CHANGELOG 派生，不手写第二份
gh release create "v$V" --verify-tag --title "$V" --notes-file /tmp/release-notes.md
```

**⑬ 更新 Connector 包并提交市场审核**（只在这次发版改了 `connector/` 或 SKILL.md 行为时做）

顺序**必须是**：npm 已发布 → 改 `connector/mcp.json` 的 `agent-ex-mcp@$V` + `connector-meta.json` 的 `version` → 打包 → 提交审核。

打包命令（`connector/skills/` 是软链，**必须先实体化**，否则 zip 里是断链）与「当前为何未提交」记在
[`docs/connector-status.md`](connector-status.md)；成品落 `artifacts/workbuddy/`，不留在仓库根目录、也不放 `dist/`。

> 反序会让市场里的 AI 照着 `SKILL.md` 跑一条挂在旧版上的命令（`init --yes` 是 0.7.0 才有的；
> 旧版会忽略它并退化成交互式、在宿主里挂住）。实测数据见 `connector/README.md`「发布顺序」。

## 2. 发版后核验（三件套）

发完不等于收录成功，三个来源分别确认：

```bash
# ① npm 侧：版本已上，且 mcpName 与 server.json.name 逐字一致
npm view agent-ex-mcp mcpName version --registry https://registry.npmjs.org --prefer-online

# ② MCP Registry 侧：status=active、isLatest=true、version 与 npm 一致
curl -sS "https://registry.modelcontextprotocol.io/v0.1/servers?search=io.github.wuruofan/agent-ex"
curl -sS "https://registry.modelcontextprotocol.io/v0.1/servers/io.github.wuruofan%2Fagent-ex/versions"

# ③ GitHub Release 侧
gh release view "v$V" --json tagName,publishedAt,name
```

判据：

| 项 | 期望 |
| :--- | :--- |
| npm | `version` = `$V`，`mcpName` = `io.github.wuruofan/agent-ex` |
| Registry（search） | `_meta."io.modelcontextprotocol.registry/official".status` = `active`，`isLatest` = `true`，`publishedAt` 已填 |
| Registry（versions） | 只列**已发布**的版本（发布后不可改；清单变更只能发新版本号） |
| GitHub | `gh release view "v$V"` 能查到，`tagName` = `v$V` |

⚠️ `mcp-publisher status` 必须带 `--status`（`active` / `deprecated` / `deleted`），否则报 `--status flag is required`。

发布完整性自查（④ 的约束有没有被破）：

```bash
git log --oneline "v$V"..HEAD      # 应为空：tag 之后无提交
git status --porcelain             # 应为空：工作区干净
```

## 3. 出错了怎么查

| 报错 | 真实含义 | 对策 |
| :--- | :--- | :--- |
| `E404 … not found or you do not have permission` | 多半不是包不存在——npmjs.org 对无权限的 PUT 故意回 404 | `curl -H "Authorization: Bearer $TOK" https://registry.npmjs.org/-/whoami`：401 = token 失效/权限不含该包；200 = 问题在权限 |
| `E401 Unauthorized` | token 不被官方源接受 | 重做 ① |
| `EOTP` | 账号开了 2FA | 见下，或改用 granular token |

**EOTP 的两个坑**：① 非 TTY 下 npm 把 authId 打码成 `***`，要真链接得给伪终端（`script -q /dev/null npm publish …`）；② stdin 必须保持打开，`( sleep 9; printf '\n' ) | script …` 会在 ENTER 后 EOF，掐断轮询并**静默失败**。最省事是在终端里手动跑。

## 4. 该用哪种凭据

| 方式 | 能力 | 适用 |
| :--- | :--- | :--- |
| `npm login` 会话 token | 直接发布，每次过 2FA | 本机手动发版首选；token 只写 `~/.npmrc` |
| granular + `read-write` + `bypass-2fa` | 直接发布，无需 2FA | 脚本化；npm 提示直发型 bypass-2fa token 2027-01 停止工作 |
| granular + `read-write-stage-only` | 进暂存队列，需网页确认；不能覆盖已发布版本 | 想要人工闸门 |
| [Trusted Publisher（OIDC）](https://docs.npmjs.com/trusted-publishers) | 免长期密钥 | CI；要求 npm CLI ≥ 11.5.1、Node ≥ 22.14，且无法创建新包 |

```bash
npm token create --bypass-2fa --expires 90 --packages-all --packages-and-scopes-permission read-write
```

> 🔒 token 只写 `~/.npmrc`（或 CI secret），**绝不贴进聊天、issue、commit、日志**。泄露了立即 `npm token revoke <id>`（`npm token list` 只列 granular token）；`revoke` 也要过 2FA，不行就去网页删。
