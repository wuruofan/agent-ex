# Progress · managed by `progressing` skill

> Last updated: 2026-12-09

> 一条目一行；详情在各自的 plan / spec 文件（见 `Detail:`）。

## Open
- [2026-12-09] 任务日志清理 — 调研完毕未开工，前置是解耦 `wait` 与日志. Done when: `agent-ex logs prune --dry-run` 存在且不改文件. Detail: docs/plans/2026-12-09-logs-prune.md
- [2026-12-09] 0.8.0 发版 — 18 个提交（2.x 兼容 / 日志 watcher / skill 过期检测），788 tests 全绿；版本号与 CHANGELOG 未写. Done when: `npm view agent-ex-mcp version` 报 0.8.0

## Paused
- [2026-12-09] 2.x 剩余取证缺口：真实配额耗尽（R1）、`execute` 脚本级超时转后台 — 不可按需制造 / 需构造更长任务. Restart: docs/specs/2026-12-03-opencode-version-detection.md
