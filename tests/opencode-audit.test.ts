import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  auditLogText,
  emptyAudit,
  isOpencodeBin,
  readRecentTaskLogs,
  scanTaskLogs,
} from "../src/opencode-audit.js";

/**
 * 这些用例钉的是**误报面**，不只是「能发现漂移」。
 * 2026-12-11 用本机 176 个真实日志实测时，第一版规则报了 1566 条假阳性 ——
 * 全是 `bash` 的 `workdir` / `command`（路径样字符串，但不是「被改动的文件」）。
 * 没有这些反向断言，把排除规则删掉测试照样全绿。
 */

const RUNNER = JSON.stringify({ type: "_runner", event: "spawn", argv: ["/opt/oc/bin/opencode", "run"] });

/** 造一条 opencode 任务日志：`_runner` 行 + 若干个 tool_use 行。 */
function log(...toolUses: Array<{ tool: string; input: Record<string, unknown> }>): string {
  const lines = [RUNNER];
  for (const t of toolUses) {
    lines.push(JSON.stringify({ type: "tool_use", part: { tool: t.tool, state: { input: t.input } } }));
  }
  return lines.join("\n") + "\n";
}

describe("opencode 日志审计 —— 能发现字段改名", () => {
  it("已知的 path 字段 ⇒ 记为解析成功，不算漂移", () => {
    const a = auditLogText(log({ tool: "read", input: { path: "/tmp/a.txt" } }));
    expect(a.logs).toBe(1);
    expect(a.toolUseEvents).toBe(1);
    expect(a.resolvedFiles).toBe(1);
    expect(a.drifts).toEqual([]);
  });

  it("参数里带了绝对路径、但字段名不认识 ⇒ 记为漂移，并报出字段名", () => {
    // 这正是 1.x → 2.x 的实际形态（`filePath` → `path`）。换成 `target` 模拟下一次漂移。
    const a = auditLogText(log({ tool: "read", input: { target: "/tmp/a.txt" } }));
    expect(a.resolvedFiles).toBe(0);
    expect(a.drifts).toEqual([{ tool: "read", field: "target", count: 1, bin: "/opt/oc/bin/opencode" }]);
  });

  it("同一组合出现多次 ⇒ 聚合成一条并累计次数", () => {
    const a = auditLogText(
      log(
        { tool: "read", input: { target: "/tmp/a.txt" } },
        { tool: "read", input: { target: "/tmp/b.txt" } },
        { tool: "edit", input: { target: "/tmp/a.txt" } },
      ),
    );
    expect(a.drifts.map((d) => `${d.tool}/${d.field}/${d.count}`)).toEqual(["read/target/2", "edit/target/1"]);
  });
});

describe("opencode 日志审计 —— 不误报", () => {
  it("shell 类工具的 workdir / command 不算漂移", () => {
    const a = auditLogText(
      log(
        { tool: "bash", input: { command: "/usr/bin/env node -v", workdir: "/tmp/proj" } },
        { tool: "shell", input: { command: "ls /tmp" } },
        { tool: "execute", input: { workdir: "/tmp" } },
      ),
    );
    expect(a.drifts).toEqual([]);
    expect(a.resolvedFiles).toBe(0);
    expect(a.toolUseEvents).toBe(3);
  });

  it("相对路径不判（信息量太低，误报率高）", () => {
    const a = auditLogText(log({ tool: "read", input: { target: "./a.txt" } }));
    expect(a.drifts).toEqual([]);
  });

  it("本来就没有文件参数的工具（如 todowrite）不算漂移", () => {
    const a = auditLogText(log({ tool: "todowrite", input: { todos: ["a", "b"] } }));
    expect(a.drifts).toEqual([]);
  });

  it("不是 opencode executor 的日志整体跳过（不拿 opencode 的解析器去解别人的事件）", () => {
    const claudeLog = JSON.stringify({ type: "_runner", event: "spawn", argv: ["/usr/local/bin/claude", "-p"] }) + "\n";
    const a = auditLogText(claudeLog + log({ tool: "read", input: { target: "/tmp/a.txt" } }).split("\n").slice(1).join("\n"));
    expect(a.logs).toBe(0);
    expect(a.skippedLogs).toBe(1);
    expect(a.drifts).toEqual([]);
  });
});

describe("opencode 日志审计 —— bin 识别", () => {
  it("只认 basename 为 opencode 的 bin（含 .exe / .cmd 包装）", () => {
    expect(isOpencodeBin("/a/node_modules/.bin/opencode")).toBe(true);
    expect(isOpencodeBin("C:\\x\\opencode.cmd")).toBe(true);
    expect(isOpencodeBin("/a/bin/opencode.exe")).toBe(true);
    expect(isOpencodeBin("/a/bin/claude")).toBe(false);
    expect(isOpencodeBin("/a/bin/opencode-dev")).toBe(false);
  });
});

describe("opencode 日志审计 —— 遍历", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aex-audit-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("目录不存在时不抛（还没跑过任务）", () => {
    const a = scanTaskLogs(join(dir, "nope"));
    expect(a).toEqual(emptyAudit());
  });

  it("按 mtime 取最近的 N 个，且只审计 opencode 的", () => {
    const old = join(dir, "task_old.jsonl");
    const neu = join(dir, "task_new.jsonl");
    const claude = join(dir, "task_claude.jsonl");
    writeFileSync(old, log({ tool: "read", input: { path: "/tmp/old.txt" } }));
    writeFileSync(neu, log({ tool: "read", input: { path: "/tmp/new.txt" } }));
    writeFileSync(claude, JSON.stringify({ type: "_runner", event: "spawn", argv: ["/x/claude"] }) + "\n");
    utimesSync(old, new Date(1000), new Date(1000));
    utimesSync(neu, new Date(2000), new Date(2000));
    utimesSync(claude, new Date(3000), new Date(3000));

    const all = scanTaskLogs(dir);
    expect(all.logs).toBe(2);
    expect(all.skippedLogs).toBe(1);

    const onlyOne = scanTaskLogs(dir, { maxLogs: 1 });
    expect(onlyOne.logs).toBe(0); // 最近的那个是 claude 日志
    expect(onlyOne.skippedLogs).toBe(1);
  });

  it("readRecentTaskLogs 只读文件头，超长日志不整份读入", () => {
    const f = join(dir, "task_big.jsonl");
    writeFileSync(f, "x".repeat(5000));
    const [head] = readRecentTaskLogs(dir, { maxBytesPerLog: 100 });
    expect(head).toHaveLength(100);
  });

  it("截断只会切断最后一行：前面的事件仍然统计得到", () => {
    mkdirSync(dir, { recursive: true });
    const f = join(dir, "task_cut.jsonl");
    const body = log({ tool: "read", input: { target: "/tmp/a.txt" } });
    writeFileSync(f, body);
    // 上限刚好落在第一行之后一点点 ⇒ 第二行（tool_use）被切断
    const a = scanTaskLogs(dir, { maxBytesPerLog: RUNNER.length + 20 });
    expect(a.logs).toBe(1);
    expect(a.drifts).toEqual([]); // 被切断的那行解析不出 JSON，跳过而不是崩
  });
});
