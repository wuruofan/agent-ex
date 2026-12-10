# Progress · managed by `progressing` skill

> Last updated: 2026-12-10

> 一条目一行；详情在各自的 plan / spec 文件（见 `Detail:`）。

## Open
- [2026-12-09] 任务日志清理 — 调研完毕未开工，前置是解耦 `wait` 与日志. Done when: `agent-ex logs prune --dry-run` 存在且不改文件. Detail: docs/plans/2026-12-09-logs-prune.md
- [2026-12-09] 0.8.0 发版 — 25 个提交（2.x 兼容 / 日志 watcher / skill 过期检测 / Codex 配置 / 配额误判修复 / 配额卡信息补全 / CI），818 tests 全绿；**决定先发并标注平台**（macOS 验证 / Linux 未验 / Windows 不支持），版本号与 CHANGELOG 未写. Done when: `npm view agent-ex-mcp version` 报 0.8.0
- [2026-12-10] CI 首跑验证 — `.github/workflows/ci.yml` 写好未推，Linux 是否真绿未知（集成测试用 fake agent，不依赖真 CLI；预检：import 大小写全匹配、lock 同步、无 BSD 专属命令）. Done when: Actions 上 linux job 绿过一次

## Paused
- [2026-12-10] `execute` 脚本级超时是否转后台 — 单次 `fetch` 的 30s 超时先触发，需构造更长脚本才能走到. Restart: docs/research/opencode-1x-vs-2x.md
