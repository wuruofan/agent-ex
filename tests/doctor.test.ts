import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync, existsSync, statSync, chmodSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { doctor, applyFixes, scanNotifyFailures, taskIdTimeMs, NOTIFY_HISTORY_DAYS, classifyKeyword, FEISHU_ERRORS } from "../src/doctor.js";
import { TOOLCHAIN_BINS, WORKER_SYSTEM_PATH_DIRS } from "../src/agent-env.js";
import { OPENCODE_VERSION, opencodeBinPath, opencodeRuntimeDir } from "../src/opencode-runtime.js";
import { BRAND } from "../src/brand.js";

let home: string;
/**
 * 用户的 home（`~/.agents/skills` 在这底下）—— **与 `home`（$AGENT_EX_HOME）不是同一个目录**。
 *
 * ⚠️ 必须注入：不注入的话 doctor 会去读**开发机真实的** `~/.agents` ⇒ 测试结果取决于
 * 开发机当时装没装 skill（2026-11-10 评审 P1-4：28 处 doctor 调用全都在读真实 home）。
 */
let userHome: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "aex-doctor-"));
  userHome = mkdtempSync(join(tmpdir(), "aex-doctor-user-"));
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  rmSync(userHome, { recursive: true, force: true });
});

/**
 * 工具链探测在真实机器上跑 `command -v` ⇒ 不注入的话，断言会取决于开发机装了什么
 * （init.ts 的同一教训）。除新增的缺口用例显式注入外，其余一律"机器上没有工具链"。
 */
const NO_TOOLCHAIN = (): null => null;

/**
 * `bin --version` 的注入点。**所有用例都要注入**：缺省实现会真的 spawn 一次二进制，
 * 而夹具里的 bin 是 `/bin/ls` 这类替身 —— 让结论取决于「这台机器的 /bin/ls 支不支持
 * --version」正是本文件开头警告过的「PATH 巧合」。
 *
 * 默认给一个**在册**版本（2.5.1）：不需要版本检查的用例因此静默通过，
 * 要测版本检查的用例自己传别的返回值。
 */
const VERSION_OK = async (): Promise<{ version: string; stderr: string }> => ({
  version: "2.5.1",
  stderr: "",
});

function writeCfg(cfg: unknown): void {
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "config.json"), JSON.stringify(cfg, null, 2));
}

/**
 * 写一个"一切正常"的夹具：config + .env 都有 webhook。
 *
 * 为什么要 .env：doctor 会检查 {env:VAR} 占位符对应的变量是否真的存在（.env 或进程环境）。
 * 只写 config 不写 .env 会被正确地报成"webhook 地址未设置" —— 那是 doctor 在正常工作，
 * 不是夹具的 bug。
 */
function writeHealthy(over: Record<string, unknown> = {}): void {
  writeCfg(baseCfg(over));
  writeFileSync(join(home, ".env"), "FEISHU_WEBHOOK_URL=https://open.feishu.cn/hook/test\n");
}

function baseCfg(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    executors: { claude: { bin: "/bin/ls" } },
    // ⚠️ cost 必须显式声明：未声明的 profile 会按 metered 处理并产出一条 info，
    // 那条 info 会让「配置干净」的断言多出一条 finding（这里显式声明成计费档，
    // 让这些用例继续只测它们各自关心的那一件事）。
    // 也不能声明成 free：free + 非 opencode executor 会触发「声明 free 但系统无法独立验证」的 warn。
    profiles: { default: { executor: "claude", env: {}, cost: "metered" } },
    notify: { feishu_webhook_url: "{env:FEISHU_WEBHOOK_URL}", dry_run: true, keyword: BRAND },
    defaults: { profile: "default", timeout_sec: 3600 },
    ...over,
  };
}

describe("doctor —— 把证据聚合成结论", () => {
  it("配置正常时 ok", async () => {
    writeHealthy();
    const r = await doctor({ home, userHome, which: NO_TOOLCHAIN, versionProbe: VERSION_OK });
    expect(r.ok).toBe(true);
    expect(r.findings.some((f) => f.severity === "error")).toBe(false);
  });

  it("dry_run=true 报为 warn（是偏好不是缺陷），并给出修复命令", async () => {
    writeHealthy();
    const r = await doctor({ home, userHome, which: NO_TOOLCHAIN, versionProbe: VERSION_OK });
    const f = r.findings.find((x) => x.title.includes("dry-run"));
    expect(f?.severity).toBe("warn");
    expect(f?.fix).toContain("config set notify.dry_run false");
  });

  it("keyword 缺失是 info 而不是 error（运行时由 config.ts 的 ??= BRAND 兜底）", async () => {
    // 夹具要补 .env：否则 webhook 那条会先报 error，遮住这条断言
    writeCfg(baseCfg({ notify: { feishu_webhook_url: "{env:FEISHU_WEBHOOK_URL}", dry_run: true } }));
    writeFileSync(join(home, ".env"), "FEISHU_WEBHOOK_URL=https://open.feishu.cn/hook/test\n");
    const r = await doctor({ home, userHome, which: NO_TOOLCHAIN, versionProbe: VERSION_OK });
    const f = r.findings.find((x) => x.title.includes("Keyword not set explicitly"));
    expect(f?.severity).toBe("info");
    expect(f?.fixable).toBeFalsy();
    // 缺失不是缺陷：整体不该因此判红
    expect(r.findings.some((x) => x.severity === "error")).toBe(false);
  });

  it("keyword 是本工具的旧产品名时报错并指出不一致（2026-10-13 零通知的根因）", async () => {
    writeCfg(baseCfg({ notify: { feishu_webhook_url: "{env:FEISHU_WEBHOOK_URL}", dry_run: true, keyword: "agent-flow-ex" } }));
    const r = await doctor({ home, userHome, which: NO_TOOLCHAIN, versionProbe: VERSION_OK });
    const f = r.findings.find((x) => x.title.includes("pre-rename product name"));
    expect(f?.severity).toBe("error");
    expect(f?.fixable).toBe(true);
    expect(f?.detail).toContain("agent-flow-ex");
    expect(f?.detail).toContain(BRAND);
  });

  it("自定义 keyword 只报 warn、不判错（机器人登记什么词是用户的界面，见 brand.ts）", async () => {
    writeCfg(baseCfg({ notify: { feishu_webhook_url: "{env:FEISHU_WEBHOOK_URL}", dry_run: true, keyword: "my-bot-word" } }));
    const r = await doctor({ home, userHome, which: NO_TOOLCHAIN, versionProbe: VERSION_OK });
    const f = r.findings.find((x) => x.title.includes("custom value"));
    expect(f?.severity).toBe("warn");
    expect(f?.fixable).toBeFalsy();
    // 文案必须说清"若机器人登记的就是这个词就忽略"，否则是把用户推向无效动作
    expect(f?.detail).toContain("my-bot-word");
    expect(f?.detail).toContain("ignore this item");
  });

  it("显式空串 keyword 是 error 且可自动修（卡片不带关键词 ⇒ 必然 19024）", async () => {
    writeCfg(baseCfg({ notify: { feishu_webhook_url: "{env:FEISHU_WEBHOOK_URL}", dry_run: true, keyword: "" } }));
    const r = await doctor({ home, userHome, which: NO_TOOLCHAIN, versionProbe: VERSION_OK });
    const f = r.findings.find((x) => x.title.includes("explicitly empty"));
    expect(f?.severity).toBe("error");
    expect(f?.fixable).toBe(true);
  });

  it("明文 webhook 落在 config.json 里报凭证泄露风险", async () => {
    writeCfg(baseCfg({ notify: { feishu_webhook_url: "https://open.feishu.cn/hook/secret", dry_run: true, keyword: BRAND } }));
    const r = await doctor({ home, userHome, which: NO_TOOLCHAIN, versionProbe: VERSION_OK });
    const f = r.findings.find((x) => x.title.includes("plaintext"));
    expect(f?.severity).toBe("error");
    expect(f?.fixable).toBe(true);
  });

  it("webhook 占位符对应的变量不在 .env 也不在环境里时报错", async () => {
    // 环境里恰好有这个变量会让断言失真 ⇒ 显式摘掉再测
    const saved = process.env.FEISHU_WEBHOOK_URL;
    delete process.env.FEISHU_WEBHOOK_URL;
    try {
      writeCfg(baseCfg());
      const r = await doctor({ home, userHome, which: NO_TOOLCHAIN, versionProbe: VERSION_OK });
      expect(r.findings.some((f) => f.title.includes("Webhook URL is not set"))).toBe(true);
    } finally {
      if (saved !== undefined) process.env.FEISHU_WEBHOOK_URL = saved;
    }
  });

  it("默认 profile 不存在时报错（会导致每次派发都失败）", async () => {
    writeCfg(baseCfg({ defaults: { profile: "ghost", timeout_sec: 3600 } }));
    const r = await doctor({ home, userHome, which: NO_TOOLCHAIN, versionProbe: VERSION_OK });
    const f = r.findings.find((x) => x.title.includes("Default profile does not exist"));
    expect(f?.severity).toBe("error");
  });

  it("executor 的 bin 不可执行时报错", async () => {
    writeCfg(baseCfg({ executors: { claude: { bin: "/definitely/not/here" } } }));
    const r = await doctor({ home, userHome, which: NO_TOOLCHAIN, versionProbe: VERSION_OK });
    expect(r.findings.some((f) => f.title.includes("bin is unusable"))).toBe(true);
  });

  /**
   * 回归：executor 的 bin 字段整个缺失时，doctor 曾直接崩
   * （resolveBinPath(undefined) → "Cannot read properties of undefined"），
   * 一条 finding 都报不出来。体检工具在配置坏了的时候最不能崩。
   */
  it("executor 缺 bin 字段时报错而不是崩掉", async () => {
    writeCfg(baseCfg({ executors: { claude: {} as never } }));
    const r = await doctor({ home, userHome, which: NO_TOOLCHAIN, versionProbe: VERSION_OK });
    expect(r.ok).toBe(false);
    const f = r.findings.find((x) => x.title.includes("has no bin"));
    expect(f?.severity).toBe("error");
    expect(f?.fix).toContain("config set executors.claude.bin");
  });

  /**
   * 回归：doctor 曾对这两处**假阴性**——报"一切正常"、exit 0，
   * 而同一份配置 loadConfig 直接抛错、server 起不来。
   * 体检工具在用户最需要它的时刻说"一切正常"，比不体检更糟。
   */
  it("timeout_sec 是字符串时报 error（曾完全沉默）", async () => {
    writeCfg(baseCfg({ defaults: { profile: "default", timeout_sec: "3600" } }));
    const r = await doctor({ home, userHome, which: NO_TOOLCHAIN, versionProbe: VERSION_OK });
    expect(r.ok).toBe(false);
    const f = r.findings.find((x) => x.title.includes("timeout_sec"));
    expect(f?.severity).toBe("error");
    // 每条 error 都得给出可复制的修复命令
    expect(f?.fix).toContain("config set defaults.timeout_sec");
  });

  it("defaults 整块缺失时报 error（曾被静态跳过名单吞掉）", async () => {
    writeCfg(baseCfg({ defaults: undefined }));
    const r = await doctor({ home, userHome, which: NO_TOOLCHAIN, versionProbe: VERSION_OK });
    expect(r.ok).toBe(false);
    expect(r.findings.some((f) => f.severity === "error")).toBe(true);
  });

  it("profile 指向未知 executor 时报 error", async () => {
    writeCfg(baseCfg({ profiles: { p: { executor: "nope", env: {} } } }));
    const r = await doctor({ home, userHome, which: NO_TOOLCHAIN, versionProbe: VERSION_OK });
    expect(r.ok).toBe(false);
    expect(r.findings.some((f) => f.title.includes("nope"))).toBe(true);
  });

  it("同一个 code 的多个实例都报出来（去重按 code+subject，不整体吞）", async () => {
    writeCfg(baseCfg({
      executors: { a: { bin: "/nope-a" }, b: { bin: "/nope-b" } },
    }));
    const r = await doctor({ home, userHome, which: NO_TOOLCHAIN, versionProbe: VERSION_OK });
    const titles = r.findings.map((f) => f.title).join(" ");
    expect(titles).toContain("\"a\"");
    expect(titles).toContain("\"b\"");
  });

  /**
   * error 必须排在 warn 前面。
   * 反例（未排序时的实际输出）：dry_run 的 warn 排第一，用户扫两行就以为
   * "只是没开投递"，而真正的病灶（明文 webhook、旧关键词）在屏幕外。
   */
  it("findings 按级别排序：error 在前，warn 在后", async () => {
    writeCfg(baseCfg({
      // warn：dry_run=true
      // error：明文 webhook
      notify: { feishu_webhook_url: "https://open.feishu.cn/hook/secret", dry_run: true, keyword: BRAND },
    }));
    const r = await doctor({ home, userHome, which: NO_TOOLCHAIN, versionProbe: VERSION_OK });
    expect(r.findings.length).toBeGreaterThan(1);
    expect(r.findings[0].severity).toBe("error");
    const lastSeverity = r.findings[r.findings.length - 1].severity;
    expect(["warn", "info", "ok"]).toContain(lastSeverity);
  });

  it("占位符形状不合规（如 {env:bad_lower}）不被误报成明文凭证", async () => {
    writeCfg(baseCfg({ notify: { feishu_webhook_url: "{env:bad_lower}", dry_run: true, keyword: BRAND } }));
    const r = await doctor({ home, userHome, which: NO_TOOLCHAIN, versionProbe: VERSION_OK });
    expect(r.findings.some((f) => f.title.includes("plaintext"))).toBe(false);
    const f = r.findings.find((x) => x.title.includes("wrong shape"));
    expect(f?.severity).toBe("error");
    // 形状不对不可自动修（自动"修"只会把一个坏值换成另一个坏值）
    expect(f?.fixable).toBeFalsy();
  });

  it("默认 profile 不存在时不可自动修（applyFixes 没有这个分支）", async () => {
    writeCfg(baseCfg({ defaults: { profile: "ghost", timeout_sec: 3600 } }));
    const r = await doctor({ home, userHome, which: NO_TOOLCHAIN, versionProbe: VERSION_OK });
    const f = r.findings.find((x) => x.title.includes("Default profile does not exist"));
    expect(f?.severity).toBe("error");
    expect(f?.fixable).toBe(false);
    // 修复命令必须是重组后仍存在的命令
    expect(f?.fix).toContain("agent-ex profile use");
  });

  it("config.json 坏掉时也能体检（不崩），并指出是 config 的问题", async () => {
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "config.json"), "{ not json");
    const r = await doctor({ home, userHome, which: NO_TOOLCHAIN, versionProbe: VERSION_OK });
    expect(r.ok).toBe(false);
    expect(r.findings[0].title).toContain("config.json");
  });

  /**
   * 回归（P2-5）：config 坏掉时的早退路径曾把 **skill 体检项一起吞掉**。
   * skill 状态与 config 无关（AGENTS.md 硬约束 6 的边界），早退不该连带吞掉它。
   */
  it("config.json 坏掉时，skill 体检项仍然在（skill 状态与 config 无关）", async () => {
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "config.json"), "{ not json");
    const r = await doctor({ home, userHome, which: NO_TOOLCHAIN, versionProbe: VERSION_OK });
    expect(r.ok).toBe(false);
    const skill = r.findings.find((f) => f.title.includes("Dispatch skill"));
    expect(skill).toBeDefined();
    expect(skill?.severity).toBe("info");
    // ⚠️ summary 不能说"其余都没查"——skill 段在早退之前已经查完了
    expect(r.summary).toContain("config-dependent checks were skipped");
    expect(r.summary).not.toContain("the rest could not be checked");
  });

  it("历史拒收记录是 warn 不是 error（且只报最近 7 天，不让 doctor 永远黄）", async () => {
    writeHealthy();
    mkdirSync(join(home, "logs"), { recursive: true });
    writeFileSync(
      join(home, "logs", "runner-task_x.log"),
      "[notifier] feishu rejected: HTTP 200 code=19024 msg=Key Words Not Found (attempt 1/3)\n",
    );
    const r = await doctor({ home, userHome, which: NO_TOOLCHAIN, versionProbe: VERSION_OK });
    const f = r.findings.find((x) => x.title.includes("in the last"));
    expect(f?.severity).toBe("warn");
    // 当前配置没问题 ⇒ 整体仍算 ok
    expect(r.ok).toBe(true);
  });

  it("历史汇总区分「受影响任务数」与「拒收次数」，并列出每个码各自的修法", async () => {
    writeHealthy();
    mkdirSync(join(home, "logs"), { recursive: true });
    // 一个任务重试 3 次 = 3 次尝试，但只算 1 个受影响任务
    writeFileSync(
      join(home, "logs", "runner-task_a.log"),
      "[notifier] feishu rejected: HTTP 200 code=19024 msg=Key Words Not Found (attempt 1/3)\n" +
      "[notifier] feishu rejected: HTTP 200 code=19024 msg=Key Words Not Found (attempt 2/3)\n" +
      "[notifier] feishu rejected: HTTP 200 code=19024 msg=Key Words Not Found (attempt 3/3)\n",
    );
    writeFileSync(
      join(home, "logs", "runner-task_b.log"),
      "[notifier] feishu rejected: HTTP 200 code=19001 msg=param invalid (attempt 1/3)\n",
    );
    const r = await doctor({ home, userHome, which: NO_TOOLCHAIN, versionProbe: VERSION_OK });
    const f = r.findings.find((x) => x.title.includes("in the last"));
    expect(f?.title).toContain("2 task(s)");       // 受影响任务数
    expect(f?.title).toContain("4 attempt(s)");    // 拒收尝试次数
    expect(f?.detail).toContain("code=19024 ×3 attempt(s)");
    // 两个码的修法互斥（改关键词 vs 换地址）⇒ 都要给，不能只给次数最多的那个
    expect(f?.fix).toContain(FEISHU_ERRORS["19024"].fix);
    expect(f?.fix).toContain(FEISHU_ERRORS["19001"].fix);
  });
});

describe("doctor —— worker PATH 的工具链缺口（path_dirs）", () => {
  /** 只让 node 与 bun 出现在"用户的 shell PATH"里。 */
  const shellWith = (map: Record<string, string>) => (n: string): string | null => map[n] ?? null;
  /**
   * 「worker 的 PATH 下解析不到」—— 默认一律解析不到，让断言不依赖开发机装了什么。
   * 判据本身要起子进程，与 `which` 同理必须注入。
   */
  const notInWorker = (): null => null;

  it("缺 path_dirs 且工具链不在 worker PATH 里时报 warn，并给出可直接执行的补全命令", async () => {
    writeHealthy();
    const r = await doctor({ home, userHome, which: shellWith({ node: "/opt/nvm/v24/bin/node" }), resolveInPath: notInWorker });
    const f = r.findings.find((x) => x.title.includes("missing the local toolchain"));
    expect(f?.severity).toBe("warn");
    // 缺口（而不是"字段缺失"）才是判据：detail 必须点名缺失的目录
    expect(f?.detail).toContain("/opt/nvm/v24/bin");
    expect(f?.fix).toBe("agent-ex profile set default path_dirs /opt/nvm/v24/bin");
    // 是补全建议，不是 error：config 本身仍可用
    expect(r.ok).toBe(true);
  });

  it("已在 path_dirs 里的目录不算缺口（不重复建议）", async () => {
    writeHealthy({ profiles: { default: { executor: "claude", env: {}, path_dirs: ["/opt/nvm/v24/bin"] } } });
    const r = await doctor({ home, userHome, which: shellWith({ node: "/opt/nvm/v24/bin/node" }), resolveInPath: notInWorker });
    expect(r.findings.some((x) => x.title.includes("missing the local toolchain"))).toBe(false);
  });

  it("工具链就在 dirname(bin) 或系统目录里时不算缺口（不制造噪音）", async () => {
    // bin 是 /bin/ls ⇒ dirname 是 /bin，node 也在 /bin
    writeHealthy();
    const inBin = await doctor({ home, userHome, which: shellWith({ node: "/bin/node" }), resolveInPath: notInWorker });
    expect(inBin.findings.some((x) => x.title.includes("missing the local toolchain"))).toBe(false);
    // 系统目录 /usr/bin 同样已覆盖
    const inUsrBin = await doctor({ home, userHome, which: shellWith({ node: "/usr/bin/node" }), resolveInPath: notInWorker });
    expect(inUsrBin.findings.some((x) => x.title.includes("missing the local toolchain"))).toBe(false);
  });

  it("同一命令有第二个提供者、worker PATH 下能解析到 ⇒ 不报缺口", async () => {
    // 2026-11-25 的误报现场：doctor 由 WorkBuddy 拉起，node 解析到 WorkBuddy 自带的目录，
    // 而 worker 的 path_dirs 里已经声明了 nvm 的 node 目录 —— worker 跑得了，不该报。
    writeHealthy({ profiles: { default: { executor: "claude", env: {}, cost: "metered", path_dirs: ["/opt/nvm/v24/bin"] } } });
    const seen: string[] = [];
    const r = await doctor({
      home,
      userHome,
      which: shellWith({ node: "/opt/workbuddy/node/22/bin/node" }),
      resolveInPath: (n, path) => {
        seen.push(path);
        return `/opt/nvm/v24/bin/${n}`;
      },
    });
    expect(r.findings.some((x) => x.title.includes("missing the local toolchain"))).toBe(false);
    // 判据问的是 worker 的 PATH（含声明的目录），不是 doctor 进程自己的 PATH
    expect(seen[0]).toContain("/opt/nvm/v24/bin");
  });

  it("已有 path_dirs 保留在前，缺失目录追加在后（顺序即优先级）", async () => {
    writeHealthy({ profiles: { default: { executor: "claude", env: {}, path_dirs: ["/opt/bun/bin"] } } });
    const r = await doctor({
      home,
      userHome,
      which: shellWith({ node: "/opt/nvm/v24/bin/node", bun: "/opt/bun/bin/bun" }),
      resolveInPath: notInWorker,
    });
    const f = r.findings.find((x) => x.title.includes("missing the local toolchain"));
    expect(f?.fix).toBe("agent-ex profile set default path_dirs /opt/bun/bin,/opt/nvm/v24/bin");
  });

  it("每个 profile 各自体检（缺口不同则命令不同）", async () => {
    writeHealthy({
      profiles: {
        a: { executor: "claude", env: {} },
        b: { executor: "claude", env: {}, path_dirs: ["/opt/nvm/v24/bin"] },
      },
      defaults: { profile: "a", timeout_sec: 3600 },
    });
    const r = await doctor({ home, userHome, which: shellWith({ node: "/opt/nvm/v24/bin/node" }), resolveInPath: notInWorker });
    const hits = r.findings.filter((x) => x.title.includes("missing the local toolchain"));
    expect(hits).toHaveLength(1);
    expect(hits[0].title).toContain('"a"');
  });

  it("显式 [] 是用户表态（只要 bin + 系统目录）⇒ 不再提示缺口", async () => {
    writeHealthy({ profiles: { default: { executor: "claude", env: {}, path_dirs: [] } } });
    const r = await doctor({ home, userHome, which: shellWith({ node: "/opt/nvm/v24/bin/node" }), resolveInPath: notInWorker });
    expect(r.findings.some((x) => x.title.includes("missing the local toolchain"))).toBe(false);
  });

  it("键缺失（从未配过 / 旧版本升级）⇒ 仍然提示缺口", async () => {
    writeHealthy();
    const r = await doctor({ home, userHome, which: shellWith({ node: "/opt/nvm/v24/bin/node" }), resolveInPath: notInWorker });
    expect(r.findings.some((x) => x.title.includes("missing the local toolchain"))).toBe(true);
  });

  it("executor 的 bin 已不可用时不再报 PATH 缺口（病灶在 bin，重复报只会稀释它）", async () => {
    writeHealthy({ executors: { claude: { bin: "/definitely/not/here" } } });
    const r = await doctor({ home, userHome, which: shellWith({ node: "/opt/nvm/v24/bin/node" }) });
    expect(r.findings.some((x) => x.title.includes("missing the local toolchain"))).toBe(false);
  });

  it("同目录的多个命令都要点名（nvm 下 node 与 npm 同目录，漏一个报告就在说谎）", async () => {
    // node 与 npm 同在 /opt/nvm/v24/bin，两个都跑不了 ⇒ 报告必须两个都提到，
    // 且目录与命令是**成对**的（不是两张清单，免得被读成笛卡尔积）。
    writeHealthy();
    const r = await doctor({
      home,
      userHome,
      which: shellWith({ node: "/opt/nvm/v24/bin/node", npm: "/opt/nvm/v24/bin/npm" }),
      resolveInPath: notInWorker,
    });
    const f = r.findings.find((x) => x.title.includes("missing the local toolchain"));
    expect(f?.detail).toContain("node/npm from /opt/nvm/v24/bin");
    // fix 命令仍按目录去重（同一目录追加一次就够）
    expect(f?.fix).toBe("agent-ex profile set default path_dirs /opt/nvm/v24/bin");
  });

  it("不同目录的命令各自成对（node 在 /a、bun 在 /b）", async () => {
    writeHealthy();
    const r = await doctor({
      home,
      userHome,
      which: shellWith({ node: "/opt/nvm/v24/bin/node", bun: "/opt/bun/bin/bun" }),
      resolveInPath: notInWorker,
    });
    const f = r.findings.find((x) => x.title.includes("missing the local toolchain"));
    expect(f?.detail).toContain("node from /opt/nvm/v24/bin");
    expect(f?.detail).toContain("bun from /opt/bun/bin");
  });

  /**
   * 默认探测（真起 `sh -c 'command -v <tool>'`）也判得对。
   *
   * 为什么挑「系统目录里没有」的命令：worker PATH 的尾段固定是 /usr/bin:/bin:/usr/sbin:/sbin，
   * 机器上若正好装了同名命令，worker 就能解析到 ⇒ 用例的前提不成立。
   * 四个候选里挑一个系统目录没有的；万一全都装了（本机几乎不可能）就跳过这条用例。
   */
  const absentInSystemDirs = (): string | undefined =>
    TOOLCHAIN_BINS.find((t) => !WORKER_SYSTEM_PATH_DIRS.some((d) => existsSync(join(d, t))));

  it.skipIf(!absentInSystemDirs())(
    "默认探测走真实 PATH 解析：worker 解析不到 ⇒ 报缺口；解析得到 ⇒ 不报",
    async () => {
      const tool = absentInSystemDirs()!;
      const shellDir = mkdtempSync(join(tmpdir(), "aex-shell-"));
      const workerDir = mkdtempSync(join(tmpdir(), "aex-worker-"));
      try {
        // 两份真的可执行文件：shell 那份与 worker 声明的那份（模拟"另一个提供者"）
        for (const d of [shellDir, workerDir]) {
          writeFileSync(join(d, tool), "#!/bin/sh\nexit 0\n");
          chmodSync(join(d, tool), 0o755);
        }
        const shellWhich = (n: string) => (n === tool ? join(shellDir, n) : null);

        // ① worker 什么都没声明 ⇒ 解析不到 ⇒ 报缺口，fix 指向 shell 那份的目录
        writeHealthy();
        const gap = await doctor({ home, userHome, which: shellWhich });
        const f = gap.findings.find((x) => x.title.includes("missing the local toolchain"));
        expect(f?.severity).toBe("warn");
        expect(f?.fix).toBe(`agent-ex profile set default path_dirs ${shellDir}`);

        // ② worker 声明了另一份 provider ⇒ 解析得到 ⇒ 不报
        //    （这正是 2026-11-25 修掉的那个误报：WorkBuddy 拉起的 doctor 曾把它报成缺口）
        writeHealthy({
          profiles: { default: { executor: "claude", env: {}, cost: "metered", path_dirs: [workerDir] } },
        });
        const ok = await doctor({ home, userHome, which: shellWhich });
        expect(ok.findings.some((x) => x.title.includes("missing the local toolchain"))).toBe(false);
      } finally {
        rmSync(shellDir, { recursive: true, force: true });
        rmSync(workerDir, { recursive: true, force: true });
      }
    },
  );
});

describe("classifyKeyword —— keyword 的四态判定（doctor 与 --fix 共用）", () => {
  it("四态互斥且可区分", () => {
    expect(classifyKeyword(undefined)).toBe("unset");
    expect(classifyKeyword("")).toBe("empty");
    expect(classifyKeyword("   ")).toBe("empty");
    expect(classifyKeyword(BRAND)).toBe("brand");
    expect(classifyKeyword("agent-flow-ex")).toBe("stale");
    expect(classifyKeyword("agent-flow")).toBe("stale");
    expect(classifyKeyword("my-bot-word")).toBe("custom");
  });
});

describe("scanNotifyFailures —— 从 runner 日志里挖证据", () => {
  it("按 code 聚合并数出受影响的任务数", () => {
    mkdirSync(join(home, "logs"), { recursive: true });
    writeFileSync(join(home, "logs", "runner-task_a.log"),
      "[notifier] feishu rejected: HTTP 200 code=19024 msg=Key Words Not Found (attempt 1/3)\n" +
      "[notifier] feishu rejected: HTTP 200 code=19024 msg=Key Words Not Found (attempt 2/3)\n");
    writeFileSync(join(home, "logs", "runner-task_b.log"),
      "[notifier] feishu rejected: HTTP 200 code=19001 msg=param invalid: incoming webhook access token invalid (attempt 1/3)\n");
    const s = scanNotifyFailures(home);
    expect(s.logs_with_rejects).toBe(2);
    expect(s.by_code["19024"]).toBe(2);
    expect(s.by_code["19001"]).toBe(1);
  });

  it("没有日志目录时返回空结果而不是抛错", () => {
    const s = scanNotifyFailures(home);
    expect(s.logs_with_rejects).toBe(0);
    expect(s.by_code).toEqual({});
  });

  // 2026-11-17：配额告警卡被拒收**不算**任务通知失败（那张卡不写 notify_failed），
  // 但它同样会留下 `[notifier] feishu rejected` ⇒ doctor 把它算进「过去被拒收的任务数」
  // ⇒ 与 DB 的 notify_failed 口径不一致。两条证据必须分桶。
  it("配额告警卡的拒收单独一桶：不算进「任务通知被拒收」", async () => {
    mkdirSync(join(home, "logs"), { recursive: true });
    // 终态卡被拒收 ⇒ 任务级（DB 里 notify_failed 会被标上）
    writeFileSync(join(home, "logs", "runner-task_a.log"),
      "[notifier] feishu rejected: HTTP 200 code=19024 msg=Key Words Not Found (attempt 1/3) card=failed\n");
    // 配额告警卡被拒收 ⇒ 提示级（DB 里 notify_failed 仍是 0）
    writeFileSync(join(home, "logs", "runner-task_b.log"),
      "[notifier] feishu rejected: HTTP 200 code=19024 msg=Key Words Not Found (attempt 1/3) card=quota_warning\n");
    const s = scanNotifyFailures(home);
    expect(s.logs_with_rejects).toBe(1);          // 只有终态卡算「受影响任务」
    expect(s.by_code["19024"]).toBe(1);
    expect(s.advisory_logs).toBe(1);
    expect(s.advisory_by_code["19024"]).toBe(1);
  });

  it("报告里两条证据分开说：任务级 vs 提示级（提示级明说不影响任务状态）", async () => {
    writeHealthy();
    mkdirSync(join(home, "logs"), { recursive: true });
    writeFileSync(join(home, "logs", "runner-task_a.log"),
      "[notifier] feishu rejected: HTTP 200 code=19024 msg=Key Words Not Found (attempt 1/3) card=failed\n");
    writeFileSync(join(home, "logs", "runner-task_b.log"),
      "[notifier] feishu rejected: HTTP 200 code=19024 msg=Key Words Not Found (attempt 1/3) card=quota_warning\n");
    const r = await doctor({ home, userHome, which: NO_TOOLCHAIN, versionProbe: VERSION_OK });
    const taskLevel = r.findings.find((x) => x.title.includes("in the last"));
    expect(taskLevel?.title).toContain("1 task(s)");
    const advisory = r.findings.find((x) => x.title.includes("quota warning"));
    expect(advisory).toBeDefined();
    expect(advisory?.title).toContain("1 task(s)");
    // 提示级那条必须说清「不影响任务状态」，否则人会以为 DB 里 notify_failed 也是 1
    expect(advisory?.detail).toContain("notify_failed");
  });

  // 2026-11-25：证据只看最近 NOTIFY_HISTORY_DAYS 天。此前一次旧事故（24 个任务被拒收）
  // 会让 doctor 永久 warn —— 配置早已修好、之后每张卡都送达，体检却始终黄着。
  it("只回看最近 7 天：旧事故不再让 doctor 永久 warn", async () => {
    writeHealthy();
    mkdirSync(join(home, "logs"), { recursive: true });
    const line = "[notifier] feishu rejected: HTTP 200 code=19024 msg=Key Words Not Found (attempt 1/3) card=failed\n";
    const oldId = `task_${(Date.now() - 40 * 24 * 3600 * 1000).toString(36)}_ab12cd`;
    const newId = `task_${(Date.now() - 2 * 24 * 3600 * 1000).toString(36)}_ab12cd`;
    writeFileSync(join(home, "logs", `runner-${oldId}.log`), line);
    expect(scanNotifyFailures(home).logs_with_rejects).toBe(0);
    // 报告层：只剩旧证据时不出这条 warn
    const r = await doctor({ home, userHome, which: NO_TOOLCHAIN, versionProbe: VERSION_OK });
    expect(r.findings.some((x) => x.title.includes("notifications rejected"))).toBe(false);

    writeFileSync(join(home, "logs", `runner-${newId}.log`), line);
    const s = scanNotifyFailures(home);
    expect(s.logs_with_rejects).toBe(1);
    expect(s.recent[0].task_id).toBe(newId);
  });

  it("文件名解析不出时间时退回 mtime", () => {
    mkdirSync(join(home, "logs"), { recursive: true });
    const p = join(home, "logs", "runner-task_a.log");
    writeFileSync(p, "[notifier] feishu rejected: HTTP 200 code=19024 msg=Key Words Not Found (attempt 1/3)\n");
    const old = new Date(Date.now() - 40 * 24 * 3600 * 1000);
    utimesSync(p, old, old);
    expect(scanNotifyFailures(home).logs_with_rejects).toBe(0);
    const fresh = new Date();
    utimesSync(p, fresh, fresh);
    expect(scanNotifyFailures(home).logs_with_rejects).toBe(1);
  });

  it("task id 里的 base36 时间戳可还原；解析不出的 id 返回 null", () => {
    const ms = Date.now();
    expect(taskIdTimeMs(`task_${ms.toString(36)}_0a1b2c`)).toBe(ms);
    expect(taskIdTimeMs("task_a")).toBeNull();
    expect(taskIdTimeMs("20261125-abcdef")).toBeNull();
    expect(NOTIFY_HISTORY_DAYS).toBe(7);
  });
});

describe("FEISHU_ERRORS —— 错误码含义与修法", () => {
  it("19001 与 19024 的修法不同（一个是换地址，一个是改关键词）", () => {
    expect(FEISHU_ERRORS["19001"].fix).toContain("webhook");
    expect(FEISHU_ERRORS["19024"].fix).toContain("keyword");
    expect(FEISHU_ERRORS["19001"].fix).not.toBe(FEISHU_ERRORS["19024"].fix);
  });
});

describe("--fix —— 只修确定性缺陷", () => {
  it("旧产品名 → 改回 BRAND，并提示如何改回去", () => {
    writeCfg(baseCfg({ notify: { feishu_webhook_url: "{env:FEISHU_WEBHOOK_URL}", dry_run: true, keyword: "agent-flow-ex" } }));
    const r = applyFixes(home);
    expect(r.applied.join()).toContain("notify.keyword");
    const cfg = JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
    expect(cfg.notify.keyword).toBe(BRAND);
    // 自动改的前提是"机器人登记的是新名"——把反悔路径告诉用户
    expect(r.notes.join()).toContain("agent-flow-ex");
  });

  it("显式空串 → 修回 BRAND（空串是能证明投递不了的配置态）", () => {
    writeCfg(baseCfg({ notify: { feishu_webhook_url: "{env:FEISHU_WEBHOOK_URL}", dry_run: true, keyword: "" } }));
    const r = applyFixes(home);
    expect(r.applied.join()).toContain("notify.keyword");
    const cfg = JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
    expect(cfg.notify.keyword).toBe(BRAND);
  });

  it("keyword 缺失 → 不动（运行时派生 BRAND；写死会冻结默认值、重新引入改名漂移）", () => {
    writeCfg(baseCfg({ notify: { feishu_webhook_url: "{env:FEISHU_WEBHOOK_URL}", dry_run: true } }));
    const r = applyFixes(home);
    expect(r.applied.join()).not.toContain("notify.keyword");
    const cfg = JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
    expect("keyword" in cfg.notify).toBe(false);
  });

  it("自定义 keyword → 不动（把能投递的配置改成不能投递是越权）", () => {
    writeCfg(baseCfg({ notify: { feishu_webhook_url: "{env:FEISHU_WEBHOOK_URL}", dry_run: true, keyword: "my-bot-word" } }));
    const r = applyFixes(home);
    expect(r.applied.join()).not.toContain("notify.keyword");
    const cfg = JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
    expect(cfg.notify.keyword).toBe("my-bot-word");
  });

  it("明文 webhook → 挪进 .env，config 留占位符", () => {
    writeCfg(baseCfg({ notify: { feishu_webhook_url: "https://open.feishu.cn/hook/abc", dry_run: true, keyword: BRAND } }));
    const r = applyFixes(home);
    expect(r.applied.join()).toContain("feishu_webhook_url");
    const cfg = JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
    expect(cfg.notify.feishu_webhook_url).toBe("{env:FEISHU_WEBHOOK_URL}");
    expect(readFileSync(join(home, ".env"), "utf8")).toContain("https://open.feishu.cn/hook/abc");
  });

  it("写进 .env 的凭证是 600（.env 已存在时也要 chmod，不能只靠 writeFileSync 的 mode）", () => {
    writeCfg(baseCfg({ notify: { feishu_webhook_url: "https://open.feishu.cn/hook/abc", dry_run: true, keyword: BRAND } }));
    // init 之后 .env 几乎总是已存在，且带着旧权限
    writeFileSync(join(home, ".env"), "EXISTING=1\n");
    chmodSync(join(home, ".env"), 0o644);
    applyFixes(home);
    const mode = statSync(join(home, ".env")).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  it("不动 dry_run（那是偏好不是缺陷）", () => {
    writeCfg(baseCfg());
    applyFixes(home);
    const cfg = JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
    expect(cfg.notify.dry_run).toBe(true);
  });

  it("只缺 cost 时 --fix 什么都不改（cost 不在可修清单里：替他表态 = 越权）", () => {
    // 未声明 cost 只是一条 info（不阻断），而 --fix 的宪章是"只修确定性缺陷"：
    // 把未声明写成 metered 语义零变化，写成 free 等于替他宣布"这个不花钱"。
    writeCfg(baseCfg({ profiles: { default: { executor: "claude", env: {} } } }));
    const before = readFileSync(join(home, "config.json"), "utf8");
    const r = applyFixes(home);
    expect(r.applied).toEqual([]);
    expect(readFileSync(join(home, "config.json"), "utf8")).toBe(before);
  });

  it("cost 值非法时 --fix 整份不落盘（validateConfig 抛 error ⇒ 说清没写进去）", () => {
    writeCfg(baseCfg({
      profiles: { default: { executor: "claude", env: {}, cost: "cheap" } },
      notify: { feishu_webhook_url: "{env:FEISHU_WEBHOOK_URL}", dry_run: true, keyword: "" },
    }));
    const before = readFileSync(join(home, "config.json"), "utf8");
    const r = applyFixes(home);
    expect(r.applied).toEqual([]);
    expect(r.skipped.join()).toContain("not written");
    expect(r.notes.join()).toContain("NOT written");
    expect(readFileSync(join(home, "config.json"), "utf8")).toBe(before);
  });

  it(".env 里已有同名变量时不覆盖（避免踩掉用户更晚改的值）", () => {
    writeCfg(baseCfg({ notify: { feishu_webhook_url: "https://open.feishu.cn/hook/abc", dry_run: true, keyword: BRAND } }));
    writeFileSync(join(home, ".env"), "FEISHU_WEBHOOK_URL=https://other/hook\n");
    const r = applyFixes(home);
    expect(r.skipped.join()).toContain("not overwritten");
    expect(readFileSync(join(home, ".env"), "utf8")).toContain("https://other/hook");
  });

  /**
   * 回归：可修项与不可修项并存时（doctor 的主场景），--fix 曾把 validateConfig 的异常
   * 一路抛到 CLI —— 用户看到 Node 栈、看不到任何 finding，且改动一个字节都没落盘。
   */
  it("配置里另有不可修的坏字段时，--fix 不抛错、不写盘，并说明哪些改动被挡下", () => {
    writeCfg(baseCfg({
      executors: { claude: { bin: "/bin/ls" }, ghost: { bin: "/definitely/not/here" } },
      notify: { feishu_webhook_url: "{env:FEISHU_WEBHOOK_URL}", dry_run: true, keyword: "" },
    }));
    const before = readFileSync(join(home, "config.json"), "utf8");
    const r = applyFixes(home); // 修复前：Error: executor "ghost" bin ... not found or not executable
    expect(r.applied).toEqual([]);                     // 没落盘就不能报"已修"
    expect(r.skipped.join()).toContain("not written");
    expect(r.notes.join()).toContain("NOT written");
    expect(readFileSync(join(home, "config.json"), "utf8")).toBe(before);
  });

  it("改动被挡下时不提示「改回去」——没改过就没什么可改回", () => {
    writeCfg(baseCfg({
      executors: { claude: { bin: "/bin/ls" }, ghost: { bin: "/definitely/not/here" } },
      notify: { feishu_webhook_url: "{env:FEISHU_WEBHOOK_URL}", dry_run: true, keyword: "agent-flow-ex" },
    }));
    const r = applyFixes(home);
    expect(r.applied).toEqual([]);
    // 旧名提示只在真的写进 config 之后才成立
    expect(r.notes.join()).not.toContain("change it back");
  });

  it("校验失败时不先把凭证写进 .env（config 没改，凭证就不该多一份拷贝）", () => {
    writeCfg(baseCfg({
      executors: { claude: { bin: "/bin/ls" }, ghost: { bin: "/definitely/not/here" } },
      notify: { feishu_webhook_url: "https://open.feishu.cn/hook/abc", dry_run: true, keyword: BRAND },
    }));
    applyFixes(home);
    expect(existsSync(join(home, ".env"))).toBe(false);
  });
});

describe("doctor --send —— 自检卡的结论里必须带飞书 code", () => {
  const original = process.env.FEISHU_WEBHOOK_URL;
  beforeEach(() => { process.env.FEISHU_WEBHOOK_URL = "https://open.feishu.cn/hook/test"; });
  afterEach(() => {
    if (original === undefined) delete process.env.FEISHU_WEBHOOK_URL;
    else process.env.FEISHU_WEBHOOK_URL = original;
  });

  it("被拒收时把 code 与 msg 写进结论（MCP 侧拿不到 stderr，此前只能看到一个布尔值）", async () => {
    writeCfg(baseCfg({ notify: { feishu_webhook_url: "{env:FEISHU_WEBHOOK_URL}", dry_run: false, keyword: BRAND } }));
    const fetchMock = vi.fn(async () => ({
      ok: true, status: 200, json: async () => ({ code: 19024, msg: "Key Words Not Found" }),
    }) as Response);
    const r = await doctor({ home, userHome, which: NO_TOOLCHAIN, versionProbe: VERSION_OK, send: true, fetchImpl: fetchMock as unknown as typeof fetch, delays: [0, 0] });
    const f = r.findings.find((x) => x.title.includes("was rejected"));
    expect(f?.severity).toBe("error");
    expect(f?.detail).toContain("code=19024");
    expect(f?.detail).toContain("Key Words Not Found");
    // 修法也跟着 code 走：19024 改关键词、19001 换地址
    expect(f?.fix).toBe(FEISHU_ERRORS["19024"].fix);
  });

  it("投递成功时记 ok", async () => {
    writeCfg(baseCfg({ notify: { feishu_webhook_url: "{env:FEISHU_WEBHOOK_URL}", dry_run: false, keyword: BRAND } }));
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ code: 0 }) }) as Response);
    const r = await doctor({ home, userHome, which: NO_TOOLCHAIN, versionProbe: VERSION_OK, send: true, fetchImpl: fetchMock as unknown as typeof fetch, delays: [0, 0] });
    const f = r.findings.find((x) => x.title.includes("Self-check card delivered"));
    expect(f?.severity).toBe("ok");
  });

  it("keyword 缺失时探针卡用有效关键词（BRAND），不能因为原始值是 undefined 就误报被拒收", async () => {
    writeCfg(baseCfg({ notify: { feishu_webhook_url: "{env:FEISHU_WEBHOOK_URL}", dry_run: false } }));
    const bodies: string[] = [];
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      bodies.push(String(init.body));
      return { ok: true, status: 200, json: async () => ({ code: 0 }) } as Response;
    });
    const r = await doctor({ home, userHome, which: NO_TOOLCHAIN, versionProbe: VERSION_OK, send: true, fetchImpl: fetchMock as unknown as typeof fetch, delays: [0, 0] });
    // 卡片里必须有关键词元素，且内容是 BRAND（与真实投递一致）
    expect(bodies[0]).toContain(BRAND);
    expect(r.findings.some((f) => f.title.includes("Self-check card delivered"))).toBe(true);
  });
});

describe("doctor —— 模型存活预检", () => {
  function writeOpencodeCfg(model: string, executor = "opencode"): void {
    writeCfg({
      executors: {
        opencode: { bin: "/bin/ls" },
        claude: { bin: "/bin/ls" },
      },
      profiles: {
        oc: {
          executor,
          env: executor === "opencode"
            ? { OPENCODE_CONFIG_CONTENT: JSON.stringify({ model }) }
            : { ANTHROPIC_MODEL: model },
        },
      },
      notify: { feishu_webhook_url: "{env:FEISHU_WEBHOOK_URL}", dry_run: true, keyword: BRAND },
      defaults: { profile: "oc", timeout_sec: 3600 },
    });
    writeFileSync(join(home, ".env"), "FEISHU_WEBHOOK_URL=https://open.feishu.cn/hook/test\n");
  }

  it("missing → error finding naming the profile and model", async () => {
    writeOpencodeCfg("prov/Offline");
    const r = await doctor({ home, userHome, which: NO_TOOLCHAIN, versionProbe: VERSION_OK, probeImpl: async () => ({ code: 0, stdout: "prov/Live\n", stderr: "" }) });
    const f = r.findings.find((x) => x.title.includes("not available"));
    expect(f?.severity).toBe("error");
    expect(f?.title).toContain('"oc"');
    expect(f?.detail).toContain("prov/Offline");
  });

  it("unknown → warn finding, never error", async () => {
    writeOpencodeCfg("prov/Maybe");
    const r = await doctor({ home, userHome, which: NO_TOOLCHAIN, versionProbe: VERSION_OK, probeImpl: async () => ({ code: 1, stdout: "", stderr: "boom" }) });
    const f = r.findings.find((x) => x.title.includes("could not be verified"));
    expect(f?.severity).toBe("warn");
    expect(r.findings.some((x) => x.severity === "error" && /model/i.test(x.title))).toBe(false);
  });

  it("ok → no model-related finding", async () => {
    writeOpencodeCfg("prov/Live");
    const r = await doctor({ home, userHome, which: NO_TOOLCHAIN, versionProbe: VERSION_OK, probeImpl: async () => ({ code: 0, stdout: "prov/Live\nprov/Other\n", stderr: "" }) });
    expect(r.findings.some((x) => /model/i.test(x.title))).toBe(false);
  });

  it("unsupported executor → no model-related finding", async () => {
    writeOpencodeCfg("claude-sonnet-4", "claude");
    let called = false;
    const r = await doctor({ home, userHome, which: NO_TOOLCHAIN, versionProbe: VERSION_OK, probeImpl: async () => { called = true; return { code: 0, stdout: "", stderr: "" }; } });
    expect(called).toBe(false);
    expect(r.findings.some((x) => /model/i.test(x.title))).toBe(false);
  });
});

describe("doctor —— profile 的 cost 档位（D4/D7）", () => {
  function writeCostCfg(profile: Record<string, unknown>): void {
    writeCfg({
      executors: { claude: { bin: "/bin/ls" }, opencode: { bin: "/bin/ls" } },
      profiles: { p: profile },
      notify: { feishu_webhook_url: "{env:FEISHU_WEBHOOK_URL}", dry_run: true, keyword: BRAND },
      defaults: { profile: "p", timeout_sec: 3600 },
    });
    writeFileSync(join(home, ".env"), "FEISHU_WEBHOOK_URL=https://open.feishu.cn/hook/test\n");
  }

  it("未声明 cost ⇒ info finding，report.ok 仍是 true（info 不阻断启动）", async () => {
    writeCostCfg({ executor: "claude", env: {} });
    const r = await doctor({ home, userHome, which: NO_TOOLCHAIN, versionProbe: VERSION_OK });
    const f = r.findings.find((x) => x.title.includes("no cost declared"));
    expect(f?.severity).toBe("info");
    expect(r.ok).toBe(true);
    // info 的文案不能复用 error 那句（会谎报「这会让 server 起不来」）
    expect(f?.detail).not.toContain("keep the server from starting");
  });

  it("cost 值非法 ⇒ error finding、report.ok=false、且不标 fixable", async () => {
    writeCostCfg({ executor: "claude", env: {}, cost: "cheap" });
    const r = await doctor({ home, userHome, which: NO_TOOLCHAIN, versionProbe: VERSION_OK });
    const f = r.findings.find((x) => x.title.includes("invalid cost"));
    expect(f?.severity).toBe("error");
    expect(f?.fixable).toBeUndefined();
    expect(r.ok).toBe(false);
  });

  it("声明 free 但结构化判定不是 free ⇒ warn（不自动改判，也不标 fixable）", async () => {
    writeCostCfg({ executor: "claude", env: {}, cost: "free" });
    const r = await doctor({ home, userHome, which: NO_TOOLCHAIN, versionProbe: VERSION_OK });
    const f = r.findings.find((x) => x.title.includes('declares cost "free"'));
    expect(f?.severity).toBe("warn");
    expect(f?.fixable).toBeUndefined();
    expect(f?.fix).toContain("agent-ex profile set p cost metered");
    expect(r.ok).toBe(true);
  });

  it("声明 free 且结构化判定就是 free（opencode + 占位符）⇒ 不报那条 warn", async () => {
    writeCostCfg({
      executor: "opencode",
      env: {
        OPENCODE_CONFIG_CONTENT: JSON.stringify({
          model: "{model:zen-free}",
          small_model: "{model:zen-free}",
        }),
      },
      cost: "free",
    });
    const r = await doctor({ home, userHome, which: NO_TOOLCHAIN, versionProbe: VERSION_OK });
    expect(r.findings.some((x) => x.title.includes('declares cost "free"'))).toBe(false);
  });
});

/**
 * 自举 runtime 的版本戳：doctor 只读 `<home>/runtime/opencode/.version`，不 spawn。
 *
 * 判据刻意是**文件**而不是 `<bin> --version`：collectConfigIssues 是同步纯函数、零 I/O，
 * 版本校准一旦写进去，每次 loadConfig 都要起一个子进程。而 bootstrap 写进 .version 的
 * 就是 `--version` 的实际输出 —— 同一个事实不必问两遍。
 */
describe("doctor: 自举 opencode 的版本戳", () => {
  /** 造一个"像 bootstrap 产出"的 runtime 目录。 */
  function writeRuntime(opts: { bin?: boolean; version?: string } = {}): void {
    const bin = opencodeBinPath(home);
    mkdirSync(dirname(bin), { recursive: true });
    if (opts.bin !== false) {
      writeFileSync(bin, "#!/bin/sh\n");
      // 必须可执行：collectConfigIssues 会判 `bin` 是否 usable（不只是存在），
      // 0644 的占位文件会被报成 error，把「版本戳」用例的背景噪音变成红灯。
      chmodSync(bin, 0o755);
    }
    const dir = opencodeRuntimeDir(home);
    if (opts.version !== undefined) writeFileSync(join(dir, ".version"), `${opts.version}\n`);
  }

  /** config 里有一个 executor 指向自举路径（profile 仍走 claude ⇒ 不触发 6c 的模型预检）。 */
  function writeCfgPointingAtRuntime(): void {
    writeCfg(baseCfg({ executors: { claude: { bin: "/bin/ls" }, opencode: { bin: opencodeBinPath(home) } } }));
    // webhook 占位符必须有真实变量，否则「Webhook URL is not set」这条 error 会掩盖本段要测的东西
    writeFileSync(join(home, ".env"), "FEISHU_WEBHOOK_URL=https://open.feishu.cn/hook/test\n");
  }

  const bootFindings = (r: Awaited<ReturnType<typeof doctor>>) =>
    r.findings.filter((f) => /bootstrapped opencode/i.test(f.title));

  it("版本戳与本版一致 ⇒ 一条 ok", async () => {
    writeRuntime({ version: OPENCODE_VERSION });
    writeCfgPointingAtRuntime();
    const r = await doctor({ home, userHome, which: NO_TOOLCHAIN, versionProbe: VERSION_OK });
    const f = bootFindings(r);
    expect(f).toHaveLength(1);
    expect(f[0].severity).toBe("ok");
    expect(f[0].title).toContain(OPENCODE_VERSION);
    expect(r.ok).toBe(true);
  });

  it("bin 在但没有版本戳 ⇒ warn，并给出可复制的重装命令", async () => {
    writeRuntime({});
    writeCfgPointingAtRuntime();
    const r = await doctor({ home, userHome, which: NO_TOOLCHAIN, versionProbe: VERSION_OK });
    const f = bootFindings(r);
    expect(f).toHaveLength(1);
    expect(f[0].severity).toBe("warn");
    expect(f[0].title).toMatch(/no version stamp/i);
    expect(f[0].fix).toContain("agent-ex init");
  });

  it("版本戳偏离本版 ⇒ warn，两个版本号都要出现（否则用户不知道该往哪边对齐）", async () => {
    writeRuntime({ version: "9.9.9" });
    writeCfgPointingAtRuntime();
    const r = await doctor({ home, userHome, which: NO_TOOLCHAIN, versionProbe: VERSION_OK });
    const f = bootFindings(r);
    expect(f).toHaveLength(1);
    expect(f[0].severity).toBe("warn");
    expect(f[0].title).toContain("9.9.9");
    expect(f[0].title).toContain(OPENCODE_VERSION);
    // 偏离不是坏掉：warn 不该把体检变红灯
    expect(r.ok).toBe(true);
  });

  it("bin 丢了但 config 还指着它 ⇒ warn（这是会真的起不来的一种）", async () => {
    writeRuntime({ bin: false, version: OPENCODE_VERSION });
    writeCfgPointingAtRuntime();
    const r = await doctor({ home, userHome, which: NO_TOOLCHAIN, versionProbe: VERSION_OK });
    const f = bootFindings(r);
    expect(f).toHaveLength(1);
    expect(f[0].severity).toBe("warn");
    expect(f[0].title).toMatch(/binary is gone/i);
  });

  it("三条 warn 的修复命令都不许带 --yes —— 那会静默重写整份 config", async () => {
    // 实测过：在「已有 2 个 profile + dry_run=false」的配置上执行 `init --yes` 之后，
    // profiles 只剩保底的一条、notify.dry_run 被改回 true。doctor 只发现了 opencode
    // 这一个问题，却让人用一条命令丢掉全部配置 —— 这不是修复，是换了一个更大的问题。
    const cases: Array<{ setup: () => void; title: RegExp }> = [
      { setup: () => writeRuntime({}), title: /no version stamp/i },
      { setup: () => writeRuntime({ version: "9.9.9" }), title: /expects/ },
      { setup: () => writeRuntime({ bin: false, version: OPENCODE_VERSION }), title: /binary is gone/i },
    ];
    for (const c of cases) {
      // 逐轮重置 runtime：writeRuntime 不写 bin ≠ 删 bin，上一轮留下的会被下一轮看见
      rmSync(join(opencodeRuntimeDir(home), ".version"), { force: true });
      rmSync(opencodeBinPath(home), { force: true });
      c.setup();
      writeCfgPointingAtRuntime();
      const r = await doctor({ home, userHome, which: NO_TOOLCHAIN, versionProbe: VERSION_OK });
      const f = bootFindings(r).find((x) => c.title.test(x.title));
      expect(f, `没找到 finding：${c.title}`).toBeDefined();
      // 允许 --download-opencode（用户已照 doctor 的指令行事），但必须是交互式
      expect(f!.fix).toContain("agent-ex init");
      expect(f!.fix).toContain("--download-opencode");
      expect(f!.fix).not.toContain("--yes");
    }
  });

  it("用户自己装的 opencode（bin 不在 runtime 下）⇒ 不产出自举相关的 finding", async () => {
    writeCfg(baseCfg({ executors: { claude: { bin: "/bin/ls" }, opencode: { bin: "/usr/local/bin/opencode" } } }));
    const r = await doctor({ home, userHome, which: NO_TOOLCHAIN, versionProbe: VERSION_OK });
    expect(bootFindings(r)).toHaveLength(0);
  });
});

describe("doctor —— opencode compat 探测体检（spec §6.3-7）", () => {
  /** opencode executor + 一个真的用它的 profile（不用的 executor 探了也不影响任何任务）。 */
  function writeCompatCfg(over: Record<string, unknown> = {}): void {
    writeCfg({
      executors: { opencode: { bin: "/bin/ls" } },
      profiles: { oc: { executor: "opencode", env: {}, cost: "metered" } },
      notify: { feishu_webhook_url: "{env:FEISHU_WEBHOOK_URL}", dry_run: true, keyword: BRAND },
      defaults: { profile: "oc", timeout_sec: 3600 },
      ...over,
    });
    writeFileSync(join(home, ".env"), "FEISHU_WEBHOOK_URL=https://open.feishu.cn/hook/test\n");
  }

  const failing = async () => ({ verdict: null as const, stderr: "boom: unknown subcommand", reason: "exit" as const });
  const okV1 = async () => ({ verdict: "v1" as const, stderr: "" });
  const okV2 = async () => ({ verdict: "v2" as const, stderr: "" });

  it("探测失败 → error：点名 run --help、点名受影响的 profile、给逃生口令", async () => {
    writeCompatCfg();
    const r = await doctor({ home, userHome, which: NO_TOOLCHAIN, versionProbe: VERSION_OK, compatProbe: failing });
    const f = r.findings.find((x) => x.title.includes("run --help"));
    expect(f?.severity).toBe("error");
    // 不能再说「任务会全部失败」：只探了**一个** profile 的环境（评审 F3）。
    expect(f?.detail).toContain('Tasks using profile "oc" will fail');
    expect(f?.detail).not.toMatch(/every task/i);
    // 但必须承认其余 profile 没探过，否则用户会以为「其它档也查过了」。
    expect(f?.detail).toMatch(/other opencode profiles/i);
    expect(f?.detail).toContain("boom: unknown subcommand");
    expect(f?.fix).toContain("AGENT_EX_OPENCODE_COMPAT");
    expect(f?.fix).toContain("config set executors.opencode.compat");
    expect(r.ok).toBe(false);
  });

  it("探测用默认档的环境，不是「配置顺序里第一个 opencode profile」", async () => {
    // 两个 opencode profile：`zfirst` 在前、`oc` 是 default。旧实现会探 zfirst。
    writeCompatCfg({
      profiles: {
        zfirst: { executor: "opencode", env: {}, cost: "metered" },
        oc: { executor: "opencode", env: {}, cost: "metered" },
      },
    });
    const seen: string[] = [];
    const r = await doctor({
      home, userHome, which: NO_TOOLCHAIN, versionProbe: VERSION_OK,
      compatProbe: async () => { seen.push("probed"); return { verdict: "v1" as const, stderr: "" }; },
    });
    expect(seen).toHaveLength(1);
    expect(r.findings.find((x) => x.title.includes("probe works"))?.detail).toContain('profile "oc"');
  });

  it("profile 占位符解析不了 → 报占位符错误，且不拿 process.env 探出假绿", async () => {
    writeCompatCfg({
      profiles: { oc: { executor: "opencode", env: { KEY: "{env:MISSING_VAR}" }, cost: "metered" } },
    });
    const r = await doctor({ home, userHome, which: NO_TOOLCHAIN, versionProbe: VERSION_OK, compatProbe: failing });
    const f = r.findings.find((x) => x.title.includes("cannot build a worker environment"));
    expect(f?.severity).toBe("error");
    expect(f?.detail).toContain("MISSING_VAR");
    // 关键：不退回 process.env 去探（否则 verdict 会变成 v1，出现一条假的 "probe works"）
    expect(r.findings.some((x) => x.title.includes("probe works"))).toBe(false);
    expect(r.findings.some((x) => x.title.includes("does not answer"))).toBe(false);
    expect(r.ok).toBe(false);
  });

  it("探测成功 → 不推断版本：v1 与 v2 两次体检的 findings 完全一致", async () => {
    writeCompatCfg();
    const a = await doctor({ home, userHome, which: NO_TOOLCHAIN, versionProbe: VERSION_OK, compatProbe: okV1 });
    const b = await doctor({ home, userHome, which: NO_TOOLCHAIN, versionProbe: VERSION_OK, compatProbe: okV2 });
    // 正向断言：真的探了、且给出一条 ok（否则这条用例现在就是空断言）
    expect(a.findings.some((x) => x.severity === "ok" && /compat probe/i.test(x.title))).toBe(true);
    // 核心：两次体检的结论**逐字相同** ⇒ doctor 没有把探测结果当成版本推断（§9.4）
    expect(a.findings).toEqual(b.findings);
    expect(a.ok).toBe(true);
    expect(a.findings.some((x) => x.severity === "error")).toBe(false);
  });

  it("显式 compat → 不探测（逃生舱不能被探测失败否决）", async () => {
    writeCompatCfg({ executors: { opencode: { bin: "/bin/ls", compat: "v1" } } });
    let called = false;
    const r = await doctor({
      home, userHome, which: NO_TOOLCHAIN, versionProbe: VERSION_OK,
      compatProbe: async () => { called = true; return { verdict: null, stderr: "", reason: "exit" }; },
    });
    expect(called).toBe(false);
    expect(r.findings.some((x) => x.severity === "error")).toBe(false);
    // 钉住时要说清「为什么没探」，否则用户看到没有 compat 项会以为体检漏了
    expect(r.findings.some((x) => x.severity === "info" && /pinned/i.test(x.title))).toBe(true);
  });

  it("非法 env 值 → error，列出合法值，且一次探测都不跑", async () => {
    process.env.AGENT_EX_OPENCODE_COMPAT = "V2";
    try {
      writeCompatCfg();
      let called = false;
      const r = await doctor({
        home, userHome, which: NO_TOOLCHAIN, versionProbe: VERSION_OK,
        compatProbe: async () => { called = true; return { verdict: "v2" as const, stderr: "" }; },
      });
      expect(called).toBe(false);
      const f = r.findings.find((x) => x.title.includes("AGENT_EX_OPENCODE_COMPAT"));
      expect(f?.severity).toBe("error");
      for (const v of ["auto", "v1", "v2"]) expect(f?.detail).toContain(v);
      expect(r.ok).toBe(false);
    } finally {
      delete process.env.AGENT_EX_OPENCODE_COMPAT;
    }
  });

  it("非法 config 值 → 只报一条 error（不能与 collectConfigIssues 那条重复）", async () => {
    writeCompatCfg({ executors: { opencode: { bin: "/bin/ls", compat: "v3" } } });
    const r = await doctor({ home, userHome, which: NO_TOOLCHAIN, versionProbe: VERSION_OK, compatProbe: failing });
    const hits = r.findings.filter((f) => f.severity === "error" && /compat/i.test(`${f.title} ${f.detail}`));
    expect(hits).toHaveLength(1);
  });

  it("非法 env 值 → fix 指向 .env（env 优先于 config，config set 对它无效）", async () => {
    process.env.AGENT_EX_OPENCODE_COMPAT = "V2";
    try {
      writeCompatCfg();
      const r = await doctor({ home, userHome, which: NO_TOOLCHAIN, versionProbe: VERSION_OK, compatProbe: failing });
      const f = r.findings.find((x) => x.title.includes("AGENT_EX_OPENCODE_COMPAT"));
      expect(f?.severity).toBe("error");
      expect(f?.fix).toContain("AGENT_EX_OPENCODE_COMPAT=auto");
      expect(f?.fix).not.toContain("config set");
    } finally {
      delete process.env.AGENT_EX_OPENCODE_COMPAT;
    }
  });

  it("探测用 worker 的环境（PATH 自建），不是进程环境", async () => {
    writeCompatCfg();
    let seen: NodeJS.ProcessEnv | undefined;
    const r = await doctor({
      home, userHome, which: NO_TOOLCHAIN, versionProbe: VERSION_OK,
      compatProbe: async (input) => { seen = input.env; return { verdict: "v1", stderr: "" }; },
    });
    expect(seen).toBeDefined();
    // worker PATH = dirname(bin) + 系统目录（不继承 shell）⇒ 与进程环境不同
    expect(seen!.PATH).not.toBe(process.env.PATH);
    expect(seen!.PATH?.split(":")).toContain("/bin");
    expect(r.findings.some((f) => f.severity === "error")).toBe(false);
  });

  it("opencode executor 配了但没有 profile 用它 → 不探测（否则「任务会全部失败」是谎报）", async () => {
    writeCfg(baseCfg({ executors: { claude: { bin: "/bin/ls" }, opencode: { bin: "/bin/ls" } } }));
    writeFileSync(join(home, ".env"), "FEISHU_WEBHOOK_URL=https://open.feishu.cn/hook/test\n");
    let called = false;
    const r = await doctor({
      home, userHome, which: NO_TOOLCHAIN, versionProbe: VERSION_OK,
      compatProbe: async () => { called = true; return { verdict: null, stderr: "", reason: "exit" }; },
    });
    expect(called).toBe(false);
    expect(r.findings.some((x) => x.title.includes("run --help"))).toBe(false);
    // 对照组：换成真用 opencode 的 profile ⇒ 就会探（证明上面不是"实现压根没这条检查"）
    writeCompatCfg();
    await doctor({
      home, userHome, which: NO_TOOLCHAIN, versionProbe: VERSION_OK,
      compatProbe: async () => { called = true; return { verdict: "v1" as const, stderr: "" }; },
    });
    expect(called).toBe(true);
  });
});

/**
 * 版本校准 + 历史日志漂移审计（6c-2 / 6c-3）。
 *
 * 两条互补：版本号只能说明「这个版本没实测过」（刚升级、还没跑过任务时只有它能提示），
 * 日志审计能说明「真的解析不出来了」（有实证）。所以两组的断言分开写 ——
 * 把其中一条删掉，另一条不该跟着变红。
 */
describe("doctor —— opencode 版本校准与日志漂移审计", () => {
  function writeOcCfg(): void {
    writeCfg({
      // bin 必须真实存在：doctor 的前置校验要求 resolveBinPath 成功，否则整段 opencode 检查会被跳过
      executors: { opencode: { bin: "/bin/ls" } },
      profiles: { oc: { executor: "opencode", env: {}, cost: "metered" } },
      notify: { feishu_webhook_url: "{env:FEISHU_WEBHOOK_URL}", dry_run: true, keyword: BRAND },
      defaults: { profile: "oc", timeout_sec: 3600 },
    });
    writeFileSync(join(home, ".env"), "FEISHU_WEBHOOK_URL=https://open.feishu.cn/hook/test\n");
  }

  const PROBE_OK = async () => ({ verdict: "v2" as const, stderr: "" });

  /** 一条最小 opencode 任务日志；`input` 决定这次工具调用能否解析出路径。 */
  function writeLog(name: string, tools: Array<{ tool: string; input: Record<string, unknown> }>): void {
    mkdirSync(join(home, "logs"), { recursive: true });
    const lines = [JSON.stringify({ type: "_runner", event: "spawn", argv: ["/opt/oc/bin/opencode", "run"] })];
    for (const t of tools) {
      lines.push(JSON.stringify({ type: "tool_use", part: { tool: t.tool, state: { input: t.input } } }));
    }
    writeFileSync(join(home, "logs", `${name}.jsonl`), lines.join("\n") + "\n");
  }

  it("版本在册 ⇒ ok（不再对每个 2.5.1 用户报一条常驻 warn）", async () => {
    writeOcCfg();
    const r = await doctor({
      home, userHome, which: NO_TOOLCHAIN, compatProbe: PROBE_OK,
      versionProbe: async () => ({ version: "2.5.1", stderr: "" }),
    });
    const f = r.findings.find((x) => x.title.includes("in the calibrated set"));
    expect(f?.severity).toBe("ok");
    expect(f?.detail).toContain("2.5.1");
    expect(r.ok).toBe(true);
  });

  it("版本不在册 ⇒ warn，并说明「不在册 ≠ 坏」、把判断交给日志审计", async () => {
    writeOcCfg();
    const r = await doctor({
      home, userHome, which: NO_TOOLCHAIN, compatProbe: PROBE_OK,
      versionProbe: async () => ({ version: "9.9.9", stderr: "" }),
    });
    const f = r.findings.find((x) => x.title.includes("has not been calibrated"));
    expect(f?.severity).toBe("warn");
    expect(f?.detail).toContain("9.9.9");
    expect(f?.detail).toMatch(/dropped silently/i);
    expect(f?.detail).toMatch(/log audit/i);
    // warn 不阻断（ok 只看 error）
    expect(r.ok).toBe(true);
  });

  it("--version 答不出 ⇒ 单独一条 warn，不许沉默", async () => {
    writeOcCfg();
    const r = await doctor({
      home, userHome, which: NO_TOOLCHAIN, compatProbe: PROBE_OK,
      versionProbe: async () => ({ version: null, reason: "exit", stderr: "illegal option" }),
    });
    const f = r.findings.find((x) => x.title.includes("--version\" did not answer"));
    expect(f?.severity).toBe("warn");
    expect(f?.detail).toContain("illegal option");
    // 与「探测跑不起来」是两条不同的病灶，不能合并
    expect(r.findings.some((x) => x.title.includes("compat probe works"))).toBe(true);
  });

  it("历史日志里有解析不全的工具调用 ⇒ warn，并点名工具与字段", async () => {
    writeOcCfg();
    writeLog("task_a", [
      { tool: "read", input: { path: "/tmp/ok.txt" } },
      { tool: "edit", input: { target: "/tmp/drift.txt" } },
      { tool: "bash", input: { command: "ls", workdir: "/tmp" } },
    ]);
    const r = await doctor({
      home, userHome, which: NO_TOOLCHAIN, compatProbe: PROBE_OK, versionProbe: VERSION_OK,
    });
    const f = r.findings.find((x) => x.title.includes("event parser cannot read"));
    expect(f?.severity).toBe("warn");
    expect(f?.detail).toContain('tool "edit"');
    expect(f?.detail).toContain('"target"');
    // shell 的 workdir 不能出现在漂移里（否则就是误报）
    expect(f?.detail).not.toContain("bash");
  });

  it("历史日志全都解析得出来 ⇒ ok，并报出扫描量", async () => {
    writeOcCfg();
    writeLog("task_a", [{ tool: "read", input: { path: "/tmp/ok.txt" } }]);
    writeLog("task_b", [{ tool: "write", input: { path: "/tmp/ok2.txt", content: "x" } }]);
    const r = await doctor({
      home, userHome, which: NO_TOOLCHAIN, compatProbe: PROBE_OK, versionProbe: VERSION_OK,
    });
    const f = r.findings.find((x) => x.title.includes("parsed cleanly"));
    expect(f?.severity).toBe("ok");
    // 扫描量写在标题里（doctor 的标题就是结论、detail 是证据）
    expect(f?.title).toContain("2 logs");
  });

  it("没有历史日志时不产 finding（新装机器不该看到一条「审计通过」的噪声）", async () => {
    writeOcCfg();
    const r = await doctor({
      home, userHome, which: NO_TOOLCHAIN, compatProbe: PROBE_OK, versionProbe: VERSION_OK,
    });
    expect(r.findings.some((x) => /parsed cleanly|event parser cannot read/.test(x.title))).toBe(false);
  });

  it("自举装的 bin 跳过版本探测（6b 已用 .version 戳判过，不重复报）", async () => {
    const bin = join(opencodeRuntimeDir(home), "node_modules", ".bin", "opencode");
    mkdirSync(dirname(bin), { recursive: true });
    writeFileSync(bin, "#!/bin/sh\nexit 0\n");
    writeFileSync(join(opencodeRuntimeDir(home), ".version"), `${OPENCODE_VERSION}\n`);
    writeCfg({
      executors: { opencode: { bin } },
      profiles: { oc: { executor: "opencode", env: {}, cost: "metered" } },
      notify: { feishu_webhook_url: "{env:FEISHU_WEBHOOK_URL}", dry_run: true, keyword: BRAND },
      defaults: { profile: "oc", timeout_sec: 3600 },
    });
    writeFileSync(join(home, ".env"), "FEISHU_WEBHOOK_URL=https://open.feishu.cn/hook/test\n");
    let probed = false;
    const r = await doctor({
      home, userHome, which: NO_TOOLCHAIN, compatProbe: PROBE_OK,
      versionProbe: async () => { probed = true; return { version: "1.19.6", stderr: "" }; },
    });
    expect(probed).toBe(false);
    expect(r.findings.some((x) => x.title.includes("calibrated set"))).toBe(false);
  });
});
