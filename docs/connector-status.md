# WorkBuddy 连接器：当前状态与复原步骤

> 结论先看这里：**包已合规，但市场路径暂时走不通** —— 个人主体不能创建连接器资产（2026-11-30）。
> 拿到企业主体资质后，按本文「复原」一节即可原样提交，不需要重做设计。

## 1. 卡在哪

在开放平台控制台创建「连接器」类型资产时被拒，原文：

```
解析失败：
个人主体暂不支持创建连接器，请升级为企业主体后使用
```

所以 `connector/` 从未提交过审核，市场里也搜不到。**这与包本身无关**——包侧自查见 §2 全绿。

需要注意的是：连接器市场走不通 ≠ agent-ex 用不了。WorkBuddy 支持手动添加自定义 MCP server
（`~/.workbuddy/mcp.json`，写法见 README「Quick start」），只是没有市场曝光和「一键连接」。

## 2. 包侧已经就绪的部分（别重做）

对照 <https://open.workbuddy.cn/docs/connector> 逐条自查过：

| 官方要求 | 我们的状态 |
| :-- | :-- |
| `source` kebab-case、全局唯一 | `agent-ex` |
| 中英文名 / 描述 / 示例齐全 | 描述中 55、英 94 字（要求 20–100），示例各 3 条（要求 2–5） |
| `auth_mode` | 省略 = 无需认证，点击即连；密钥留在用户本机 `$AGENT_EX_HOME/.env` |
| `mcp.json` 仅一个 Server、stdio 配置正确 | 唯一 `agent-ex`，`npx -y agent-ex-mcp@<version>` |
| `minWorkbuddyVersion` 与所用字段匹配 | 用了 `mcpServers[].runtime`（v5.0.0 字段）⇒ 声明 `5.0.0` |
| 图标 | `icon.svg` 128×128，圆角背景，小尺寸可辨 |
| Skill（MCP 方案可选） | `skills/agent-ex-dispatch/` 含 `SKILL.md` + 2 个 references |
| 包内无真实凭证 | 全包扫描无 token / key |
| 从 registry 装回能跑 | 0.7.0 装回冒烟：6 个工具注册、`ALL_OK` |

## 3. 复原：拿到企业主体后怎么提交

**① 认证明细**：<https://open.workbuddy.cn> 入驻 → 企业主体资质认证（企业主体还要选 1–5 个服务类目）。

**② 确认版本号对齐**：`connector/connector-meta.json` 的 `version` 与 `connector/mcp.json` 的
`agent-ex-mcp@<version>` 必须等于**已经发布到 npm 的版本**。这一步现在得靠人做——`connector/` 已从发版流程摘除
（见 §5），`tests/connector-package.test.ts` 只校验包内两处版本自洽，不再拿 `package.json` 比。

**③ 打提交包**（`connector/skills/` 是软链，`cp -RL` 那步不能省，否则 zip 里是断链）：

```bash
V=$(node -p "require('./connector/connector-meta.json').version")
rm -rf artifacts/workbuddy && mkdir -p artifacts/workbuddy/agent-ex
cp connector/connector-meta.json connector/mcp.json connector/icon.svg artifacts/workbuddy/agent-ex/
mkdir -p artifacts/workbuddy/agent-ex/skills
cp -RL connector/skills/agent-ex-dispatch artifacts/workbuddy/agent-ex/skills/
( cd artifacts/workbuddy/agent-ex && zip -r -X "../agent-ex-connector-$V.zip" . -x '.DS_Store' -x '__MACOSX/*' )
unzip -l "artifacts/workbuddy/agent-ex-connector-$V.zip"  # 期望：6 个文件 + 3 个目录，无软链
```

> 为什么不用 `dist/`：它在 `package.json` 的 `files` 白名单里，产物放进去会被**打进下一个 npm 包**
> （实测 91 文件 / 260.8 kB → 99 文件 / 653.9 kB）。`artifacts/` 已在 `.gitignore` 里，且不在白名单。

**④ 控制台操作**：创建「连接器」资产 → 接入方案选 **MCP** → 上传 `artifacts/workbuddy/agent-ex-connector-$V.zip`
→ 展示信息按 `connector-meta.json` 填 → 对照检查清单自查 → 提交审核。
流程：安全扫描 → AI 审核 → 人工抽检 → 转「待发布」→ 点发布上架。

**⑤ 审核必答三条**（详细举证在 [`../connector/README.md`](../connector/README.md) §「上架前已解决 / 仍需在文案里说清」）：
拉起本机 CLI 并跳过权限确认、会下载并执行第三方二进制（opencode-ai / MIT / 版本钉死 / `--version` 校验）、
zen 免费池会把 prompt 与读到的文件发往 `opencode.ai`。第三条建议直接写进市场描述。

## 4. 已知风险：Skill 体量

`skills/agent-ex-dispatch/SKILL.md` 约 93KB，另有 `references/confidence-check.md` 42KB。规范写的是
「保持简洁」，审核方**可能**要求精简。若要降低风险，可给市场版做一个只保留「何时派单 + 派发流程 + 验收闸门」
的短版 SKILL.md，细则留在 references 按需读。

## 5. 与发版流程的关系：已摘除

`connector/` **不在发版流程里**（`docs/release.md` 没有对应步骤），版本号也不再随 `npm version` 同步。
代价是包里 pin 的版本停在停更那一刻（当前 `0.8.0`），所以**复原提交前必须重新对齐**（§3②）：

- 把 `connector-meta.json` 的 `version` 与 `mcp.json` 的 `agent-ex-mcp@<version>` 改成**当前已发布到 npm 的版本**；
- 顺序硬约束不变：**先发 npm，再改 connector，最后提交审核**。反了会让市场里的 AI 跑一条挂在旧版上的命令
  （`init --yes` 是 0.7.0 才有的，0.6.0 会退化成交互式并在宿主里挂住）；
- 改了上架包内容（含 SKILL.md 行为）⇒ 审核通过后要**重新提交审核**。
