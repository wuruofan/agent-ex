# Progress · managed by `progressing` skill

> Last updated: 2026-12-10

> 一条目一行；详情在各自的 plan / spec 文件（见 `Detail:`）。

## Open
- [2026-12-09] 任务日志清理 — 调研完毕未开工，前置是解耦 `wait` 与日志. Done when: `agent-ex logs prune --dry-run` 存在且不改文件. Detail: docs/plans/2026-12-09-logs-prune.md
- [2026-12-09] 0.8.0 发版 — 23 个提交（2.x 兼容 / 日志 watcher / skill 过期检测 / Codex 配置 / 配额误判修复），801 tests 全绿；版本号与 CHANGELOG 未写. Done when: `npm view agent-ex-mcp version` 报 0.8.0
- [2026-12-10] 配额 429 的 `retryAfterMs` 未surface — 免费池耗尽实测带 ≈13.2h 冷却，但只进了任务日志，卡片与 error 都没提. Done when: 失败卡片或 error 文本出现「约 N 小时后重试」. Restart: docs/specs/2026-12-03-opencode-version-detection.md

## Paused
- [2026-12-10] `execute` 脚本级超时是否转后台 — 单次 `fetch` 的 30s 超时先触发，需构造更长脚本才能走到. Restart: docs/research/opencode-1x-vs-2x.md
