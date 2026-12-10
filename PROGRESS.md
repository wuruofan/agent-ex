# Progress · managed by `progressing` skill

> Last updated: 2026-12-10

> 一条目一行；详情在各自的 plan / spec 文件（见 `Detail:`）。

## Open
- [2026-12-09] 任务日志清理 — 调研完毕未开工，前置是解耦 `wait` 与日志. Done when: `agent-ex logs prune --dry-run` 存在且不改文件. Detail: docs/plans/2026-12-09-logs-prune.md
- [2026-12-09] 0.8.0 发版 — 27 个提交（2.x 兼容 / 日志 watcher / skill 过期检测 / Codex 配置 / 配额误判修复 / 配额卡信息补全 / CI），macOS 818 passed + Linux CI **823 passed / 0 skipped**；**决定先发并标注平台**（macOS 验证 / Linux 已进 CI / Windows 不支持），版本号与 CHANGELOG 未写. Done when: `npm view agent-ex-mcp version` 报 0.8.0
- [2026-12-10] 真 CLI × Linux 契约（L2）— CI 只验 agent-ex 自身逻辑（fake agent 替身）；真 `opencode run --help` 的 spawn 与 v1/v2 判定在 Linux 上仍未验. Done when: 一个 linux job 装 1.x/2.x 真包并断言 probeCompat 判 v1/v2. Restart: `.github/workflows/ci.yml`

## Paused
- [2026-12-10] `execute` 脚本级超时是否转后台 — 单次 `fetch` 的 30s 超时先触发，需构造更长脚本才能走到. Restart: docs/research/opencode-1x-vs-2x.md
