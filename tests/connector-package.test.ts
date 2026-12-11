import { describe, expect, it } from "vitest";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// 按 WorkBuddy 开放平台的 Connector 规范钉住上架包：
// https://open.workbuddy.cn/docs/connector
// 该包已**停更**（个人主体无法创建连接器资产，见 docs/connector-status.md）⇒ 不再随发版同步版本号。
// 这些断言只保证「将来真要提交时，包里不会缺字段、也不会自相矛盾」。
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const connectorDir = join(repoRoot, "connector");

const readJson = (p: string) => JSON.parse(readFileSync(p, "utf8"));
const pkg = readJson(join(repoRoot, "package.json"));
const meta = readJson(join(connectorDir, "connector-meta.json"));
const mcp = readJson(join(connectorDir, "mcp.json"));

describe("connector 上架包（WorkBuddy Connector 规范）", () => {
  it("目录里该有的文件都在", () => {
    for (const f of ["connector-meta.json", "mcp.json", "icon.svg", "skills/agent-ex-dispatch/SKILL.md"]) {
      expect(existsSync(join(connectorDir, f)), f).toBe(true);
    }
  });

  it("connector-meta.json 必填字段齐全", () => {
    for (const key of ["name", "name_en", "description", "description_zh", "description_en", "source", "version", "examples_zh", "examples_en"]) {
      expect(meta[key], key).toBeTruthy();
    }
  });

  it("source 是 kebab-case（规范要求全局唯一标识）", () => {
    expect(meta.source).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
  });

  it("名称 2~20 字符、描述 20~100 字符、示例 2~5 条", () => {
    expect(meta.name.length).toBeGreaterThanOrEqual(2);
    expect(meta.name.length).toBeLessThanOrEqual(20);
    for (const key of ["description", "description_zh", "description_en"]) {
      expect(meta[key].length, key).toBeGreaterThanOrEqual(20);
      expect(meta[key].length, key).toBeLessThanOrEqual(100);
    }
    for (const key of ["examples_zh", "examples_en"]) {
      expect(meta[key].length, key).toBeGreaterThanOrEqual(2);
      expect(meta[key].length, key).toBeLessThanOrEqual(5);
    }
  });

  it("包内版本自洽（connector-meta 与 mcp.json 的 pin 不能互相矛盾）", () => {
    // 不再与 package.json 比：connector/ 已停更。提交前必须按
    // docs/connector-status.md §3② 重新对齐到「已发布到 npm 的版本」。
    const pinned = mcp.mcpServers["agent-ex"].args.find((a: string) => a.startsWith("agent-ex-mcp@"));
    expect(pinned, "mcp.json 的 args 必须钉一个确切版本").toBe(`agent-ex-mcp@${meta.version}`);
  });

  it("mcp.json 只配一个 stdio server，且用托管 Node 运行时", () => {
    expect(Object.keys(mcp.mcpServers)).toHaveLength(1);
    const s = mcp.mcpServers["agent-ex"];
    expect(s.type).toBe("stdio");
    expect(s.command).toBe("npx");
    // node:sqlite 要求 >=22.5，必须让客户端准备运行时，别指望用户机器自带
    expect(s.runtime).toEqual({ type: "node", version: ">=22.5.0" });
    // 用到了 v5.0.0 才有的 runtime 字段 ⇒ 必须声明最低客户端版本
    expect(meta.minWorkbuddyVersion).toBe("5.0.0");
  });

  it("上架包里没有任何真实凭据", () => {
    const raw = readFileSync(join(connectorDir, "mcp.json"), "utf8") + readFileSync(join(connectorDir, "connector-meta.json"), "utf8");
    expect(raw).not.toMatch(/sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{20,}|https?:\/\/[^"]*@/);
  });
});

// 发布产物（tarball / 连接器 zip）只能落 artifacts/：dist/ 在 files 白名单里，
// 往里放包会让 npm 把上一个版本的 tarball 打进下一个版本（实测 91 文件 → 99 文件）。
describe("发布产物落点", () => {
  it("dist 在 files 白名单里 —— 所以它只能放编译产物", () => {
    expect(pkg.files).toContain("dist");
    expect(pkg.files).not.toContain("artifacts");
  });

  it("dist/ 里没有 .tgz / .zip", () => {
    const dist = join(repoRoot, "dist");
    if (!existsSync(dist)) return; // 没构建过就没有可检查的
    const archives = readdirSync(dist, { recursive: true })
      .filter((p) => /\.(tgz|zip)$/i.test(String(p)) && statSync(join(dist, String(p))).isFile());
    expect(archives, `这些产物会被打进下一个 npm 包：${archives.join(", ")}`).toEqual([]);
  });
});
