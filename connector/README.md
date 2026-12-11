# connector — WorkBuddy Connector 市场上架包

这个目录是 **给 WorkBuddy 开放平台审核用的**，不随 npm 包分发（`package.json` 的 `files` 不含它）。
规范原文：<https://open.workbuddy.cn/docs/connector>

> **当前状态：未提交。** 2026-11-30 在控制台创建连接器资产被拒（个人主体不支持，需升级企业主体）。
> 包侧已按规范自查通过，**复原步骤与打包命令见 [`../docs/connector-status.md`](../docs/connector-status.md)**。

## 目录结构

| 文件 | 作用 |
| :--- | :--- |
| `connector-meta.json` | 市场展示元信息：名称 / 中英描述 / 示例 / `source`（唯一 ID）/ 最低客户端版本 |
| `mcp.json` | 连接参数：`npx -y agent-ex-mcp@<version>`，声明托管 Node 运行时（`node:sqlite` 要求 ≥22.5） |
| `icon.svg` | 市场图标 |
| `skills/agent-ex-dispatch/` | **软链到仓库根 `skills/agent-ex-dispatch`** —— 只存一份，改 skill 不用改两处；`zip` 会跟随软链打进包 |

- 没有 `auth_mode`：本连接器不需要任何平台侧凭证（模型密钥留在用户自己的 `$AGENT_EX_HOME/.env`，不该进上架包）。
- 没有 `token-schema.json`：同理，`AGENT_EX_HOME` 走默认 `~/.agent-ex`，不需要用户填。

## 上架前已解决 / 仍需在文案里说清

1. ✅ **裸 ENOENT 已修**（原先实测：`ENOENT: no such file or directory, open '~/.agent-ex/config.json'`）。
   现在全新环境的 `agent_ex_submit` 返回结构化对象，`isError` 不再是裸异常：
   ```json
   { "error": "...", "error_code": "not_initialized",
     "next_command": "npx agent-ex-mcp@0.8.0 init",
     "download_hint": "... --download-opencode ..." }
   ```
   `download_hint` 是随 `not_initialized` 一起返回的通用提示（不是探测结果——此时还读不到 config，
   无从判断有没有 CLI），所以它的措辞是「如果没有装 CLI，就加这个 flag」。
2. ⚠️ **首次使用需要一条 setup 命令**（**这是唯一剩下的产品口径，不是代码阻塞项**）：
   连接器不是「点完即用」——干净机器上仍需跑一次 `init`（写 `config.json` + 装/选 agent CLI）。
   这条路已做到**零终端**：`skills/agent-ex-dispatch/SKILL.md` 里写了
   「收到 `not_initialized` → 先问用户 → 代跑 `init --yes --download-opencode`」。
   市场描述与 FAQ 必须提这一句，否则用户会以为连上就能派单。
3. **安全口径要提前想好怎么解释**：本连接器的能力是「在本机拉起 CLI agent 并跳过权限确认」（claude `--dangerously-skip-permissions` / opencode `--auto`），必然会被问「是否高危系统操作」。准备好一段说明：worker 只能通过 `profile.path_dirs` 拿到受控 PATH、环境不继承 shell、数据目录 `$AGENT_EX_HOME` 权限 600、模型密钥只在用户本机 `.env`。
4. **审核一定会问「是否下载并执行第三方二进制」**：答案是**会**，条件如下，逐条可举证：
   - 只在用户显式同意时（交互 `y/N` 默认 **N**；非交互必须带 `--download-opencode`，`--yes` 单独跑**不下载**）；
   - 来源 npm 官方包 `opencode-ai`，**MIT** 许可，**版本固定**为本版 agent-ex 校准过的版本（`src/opencode-runtime.ts` 的 `OPENCODE_VERSION`），不用 `@latest`；
   - 装完跑一次 `--version` 校验，写版本戳 `.version`；不匹配按失败处理，不留半成品配置；
   - 装在 `$AGENT_EX_HOME/runtime/` 内，不碰系统路径、不写全局环境。
5. **隐私必须写进市场文案**：走 zen 免费池时，任务 prompt 与 worker 读到的文件内容会发往 `opencode.ai`；免费池会轮换、可能 429（任务落 `failed` 并给出可读原因，不是挂住）。

## 提交流程

1. 在 <https://open.workbuddy.cn> 入驻 → 完成开发者/企业资质认证。
2. 创建「连接器」类型资产（选 MCP 方案），把本目录内容填进去 / 上传。
3. 对照开放平台的「提交检查清单」自查（`connector-meta.json` 字段完整、中英双语、无真实密钥、`runtime` 用到 v5.0.0 字段已声明 `minWorkbuddyVersion`）。
4. 提交审核 → 通过后资产转「待发布」→ 点发布，即可在 WorkBuddy 连接器市场搜到。

> 平台未公开审核时长与提交表单直链，走开放平台控制台即可；文档只写了「打包提交至 WorkBuddy 团队审核」。

## 发布顺序（硬约束，别反）

**先发 npm 包 → 再改 `connector/mcp.json` 的版本 → 最后提交审核。**

反序会让市场里的 AI 照着 `SKILL.md` 跑一条**会卡死的命令**：SKILL 要求它在收到
`not_initialized` 时执行 `init --yes`，而这个 flag 是 0.7.0 才有的。0.6.0 会忽略它、
退化成交互式 readline，在 stdio 被宿主长期持有的环境里**挂住不返回**。

实测（把 0.6.0 装到临时目录直接运行，stdin 保持打开模拟宿主）：

| 版本 | 命令 | 结果 |
| :-- | :-- | :-- |
| 0.6.0 | `init` | 10s 未退出 |
| 0.6.0 | `init --yes` | 10s 未退出（flag 被忽略） |
| 0.7.0 | `init --yes` | exit 0，76ms |

## 版本与打包（已停更，只在复原时用）

**本包不随发版更新版本号** —— 个体主体无法创建连接器资产，`connector/` 已从发版流程摘除
（见 [`../docs/connector-status.md`](../docs/connector-status.md) §5）。包内 pin 的版本停在 `0.8.0`。

真要提交时（拿到企业主体后），两件事都按那份文档做：

- **对齐版本**：`connector-meta.json` 的 `version` 与 `mcp.json` 的 `agent-ex-mcp@<version>` 改成**当前 npm 上已发布的版本**。
  `tests/connector-package.test.ts` 只保证这两处不互相矛盾，**不会**替你发现它们对不上 npm。
- **打包**：**命令只有一处**，见 [`../docs/connector-status.md`](../docs/connector-status.md) §③ —— `cp -RL` 实体化
  `skills/` 软链，产物落 `artifacts/workbuddy/`（`artifacts/` 已在 `.gitignore` 中）。

> 别从 `connector/` 里直接把当前目录打成一个包：它会把本文件 `README.md` 也带上（`unzip -l` 从 9 条变
> 10 条），输出还落在仓库根；而且软链一旦是断的，它不会报错，只会安静地打出一个**空 `skills/` 目录**，
> 市场里就没有 skill 了。
