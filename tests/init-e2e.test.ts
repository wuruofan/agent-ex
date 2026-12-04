import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { PassThrough } from "node:stream";
import * as readline from "node:readline/promises";
import { mkdtempSync, rmSync, readFileSync, existsSync, readdirSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInit } from "../src/init.js";
import { packageVersion } from "../src/pkg-version.js";

/**
 * init 的端到端行为。
 *
 * 驱动方式：用 PassThrough 喂答案（runInit 的签名本来就接受可注入的输入流），
 * 而不是 spawn 子进程 —— 后者要跟 readline 的流式输出赛跑，答案极易滞后一拍。
 *
 * 这些用例钉的是 2026-10-16 实测到的三个真实缺陷：
 *   1. 重跑 init 会静默丢掉旧 profile、把 dry_run 打回 true；
 *   2. 覆盖前只有一句 "Overwrite?"，用户不知道自己要放弃什么；
 *   3. 校验失败时坏 config 已落盘、旧 config 已被覆盖且无法恢复。
 */
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "aex-init-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); restoreReadline(); });

/**
 * 逐条喂入答案。
 *
 * ⚠️ 不能靠往输入流里"写行"来对齐提示——2026-11-09 实测踩过：
 * readline 在**没有待答问题**时收到的一行会被当成普通 'line' 事件**丢掉**，
 * 那行答案就此消失，后面的答案整体错位一格，init 的流程随之改变
 * （表现为本文件里 yes/no 用例在并行负载下偶发红）。
 * 靠"睡一拍"（setImmediate）去猜时机也救不了：负载一变就又错位。
 *
 * ⇒ 改成**在问题被问出的那一刻，把答案当作"用户输入"注入**（rl.write）：
 * readline 的状态机正常走完（提示正确打印、内部 pending 状态被消费、
 * 回调经由真实的 line 事件触发），而答案与问题**一一对应**，零时序依赖。
 *
 * 拦的是 `node:readline/promises` 的 Interface —— init 用的就是它
 * （question() 返回 Promise 而非回调；且它与 node:readline 是**两个不同的类**，
 * patch 错类会完全打不中）。
 * 提示语仍由 readline 自己写进 stdout（测试要抓的就是它）。
 */
const rlProto = readline.Interface.prototype as unknown as {
  question: (this: readline.Interface, query: string, options?: unknown) => Promise<string>;
};
/** 模块加载时捕获一次原方法：避免重复安装时把"已打补丁的版本"当成原方法再包一层。 */
const ORIG_QUESTION = rlProto.question;
/** 当前待答的答案队列（null = 没有 feeder 在跑 ⇒ 原样转发）。 */
let answerQueue: string[] | null = null;

function feeder(answers: string[]): { stream: PassThrough; done: Promise<void> } {
  const s = new PassThrough();
  answerQueue = answers.slice();
  rlProto.question = function (this: readline.Interface, query: string, options?: unknown): Promise<string> {
    const p = ORIG_QUESTION.call(this, query, options);
    const next = answerQueue && answerQueue.length > 0 ? answerQueue.shift() : undefined;
    // 当作用户输入注入：readline 会像收到用户敲的一行那样处理它
    if (next !== undefined) this.write(next + "\n");
    return p;
  };
  return { stream: s, done: Promise.resolve() };
}

/** 还原 readline 原型：node:readline 是内置模块，同一 worker 里跨测试文件共享。 */
function restoreReadline(): void {
  rlProto.question = ORIG_QUESTION;
  answerQueue = null;
}

const EXISTING = {
  executors: { claude: { bin: "/bin/ls", extra_flags: [] } },
  profiles: {
    "minimax-3": { executor: "claude", env: { ANTHROPIC_MODEL: "MiniMax-M3[1m]" } },
    "ds-v4": { executor: "claude", env: { ANTHROPIC_MODEL: "deepseek-v4-pro[1m]" } },
  },
  notify: { feishu_webhook_url: "{env:FEISHU_WEBHOOK_URL}", dry_run: false, keyword: "agent-flow-ex" },
  defaults: { profile: "ds-v4", timeout_sec: 5400 },
};

function seedExisting(home: string): void {
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "config.json"), JSON.stringify(EXISTING, null, 2));
}

function readCfg(home: string): Record<string, any> {
  return JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
}

describe("init 的 CLI 探测与选择", () => {
  const originalHome = process.env.AGENT_EX_HOME;
  afterEach(() => {
    if (originalHome === undefined) delete process.env.AGENT_EX_HOME;
    else process.env.AGENT_EX_HOME = originalHome;
  });

  /**
   * 回归：只装了 opencode 的人看到的却是
   *   "Executor to configure (claude/opencode) [claude]:"
   * ——答案唯一（只能 opencode），而且**默认值还指向没装的 claude**：
   * 直接回车就会配出一个根本不存在的 executor，还得再手打一遍它的绝对路径。
   */
  it("只探测到一个 CLI 时不再问「用哪个」，直接用那个", async () => {
    const home = join(dir, "home2");
    process.env.AGENT_EX_HOME = home;
    const out: string[] = [];
    const origLog = console.log;
    console.log = (...a: unknown[]) => { out.push(a.join(" ")); };
    try {
      // 答案序列里**没有** executor 那一项：只回答 bin / profile / zen / webhook / timeout
      // （新目录 ⇒ 没有"覆盖确认"与"同意变更"两个问题）
      await runInit(
        feeder(["", "default", "", "", "3600"]).stream,
        { which: (n) => (n === "opencode" ? "/bin/ls" : null) },
      );
    } finally {
      console.log = origLog;
    }
    const text = out.join("\n");
    // 不该再问
    expect(text).not.toContain("Which agent CLI to use");
    expect(text).not.toContain("Executor to configure");
    // 直接用探测到的那个
    expect(text).toContain("Using opencode");
    // 而且配置里就是 opencode（不是没装的那个 claude）
    const cfg = readCfg(home);
    expect(Object.keys(cfg.executors)).toEqual(["opencode"]);
  });

  it("探测到两个时才问用哪个，且默认是探测到的第一个", async () => {
    const home = join(dir, "home3");
    process.env.AGENT_EX_HOME = home;
    const out: string[] = [];
    const origLog = console.log;
    console.log = (...a: unknown[]) => { out.push(a.join(" ")); };
    try {
      // 答案：用哪个(claude) / bin(用探测到的) / profile / preset / key / webhook / timeout
      // （新目录 ⇒ 没有"覆盖确认"与"同意变更"两个问题）
      // 探测到的路径用 /bin/ls（真实存在且可执行）——写假的路径会在写盘前校验时失败
      await runInit(
        feeder(["claude", "", "default", "minimax", "", "", "3600"]).stream,
        { which: () => "/bin/ls" },
      );
    } finally {
      console.log = origLog;
    }
    const text = out.join("\n");
    // 两个都列出来了
    expect(text).toContain("claude");
    expect(text).toContain("opencode");
    // 配置里是选中的那个
    const cfg = readCfg(home);
    expect(Object.keys(cfg.executors)).toEqual(["claude"]);
  });

  /**
   * 回归：yes/no 型提问原先用 `[N]` / `[Y]` 后缀。
   *
   * `[N]` 只说"默认值是 N"，没说还能按什么；Unix 惯例是 `(y/N)`——
   * **小写=可选的答案，大写=回车即取的默认值**，一眼看出"按 N 就是不"。
   *
   * ⚠️ 断言方式：提问走的是 `rl.question`（直接写 stdout），**不经过 console.log**，
   * 所以必须捕获 stdout 本身，捕获 console.log 抓不到提示语。
   */
  it("yes/no 型提问用 (y/N) / (Y/n) 形式", async () => {
    const home = join(dir, "home4");
    process.env.AGENT_EX_HOME = home;
    // `(Y/n)` 只在「环境里已有该 provider 的密钥」时才出现（collectSecret 的 detect 分支）。
    // 不设它 ⇒ 这个问题根本不问 ⇒ 断言必红。测试必须自己声明前提，不能指望跑测机器的环境
    // （2026-12-04：这条在没配 MINIMAX_API_KEY 的机器上一直红，包含 main）。
    const prevKey = process.env.MINIMAX_API_KEY;
    process.env.MINIMAX_API_KEY = "sk-test-000000000000";
    // ⚠️ 提问走 readline（直接写 process.stdout.write），**不经过 console.log**
    const out: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    (process.stdout as unknown as { write: unknown }).write = (chunk: unknown, ...rest: unknown[]) => {
      out.push(String(chunk));
      return true;
    };
    try {
      await runInit(
        feeder(["claude", "", "default", "minimax", "", "", "3600"]).stream,
        { which: () => "/bin/ls" },
      );
    } finally {
      (process.stdout as unknown as { write: unknown }).write = origWrite;
      if (prevKey === undefined) delete process.env.MINIMAX_API_KEY;
      else process.env.MINIMAX_API_KEY = prevKey;
    }
    const text = out.join("");
    // 旧形式不该再出现
    expect(text).not.toContain("[N]");
    expect(text).not.toContain("[Y]");
    expect(text).not.toContain("[Y/n]");
    // 新形式在
    expect(text).toMatch(/\(y\/N\)|\(Y\/n\)/);
  });

  it("覆盖确认的长提示分多行（不顶满终端宽度）", async () => {
    const home = join(dir, "home5");
    mkdirSync(home, { recursive: true });
    // 放一个既有 config ⇒ 触发覆盖确认
    seedExisting(home);
    process.env.AGENT_EX_HOME = home;

    // ⚠️ 两个通道要分别捕获：
    //  - 说明文字走 console.log（**vitest 会拦截它**，不经过 process.stdout.write）
    //  - 提问走 readline（直接写 process.stdout.write）
    const logged: string[] = [];
    const written: string[] = [];
    const origLog = console.log;
    const origWrite = process.stdout.write.bind(process.stdout);
    console.log = (...a: unknown[]) => { logged.push(a.join(" ")); };
    (process.stdout as unknown as { write: unknown }).write = (chunk: unknown, ...rest: unknown[]) => {
      written.push(String(chunk));
      return true;
    };
    try {
      await runInit(
        feeder(["n", "", "default", "minimax", "", "", "3600"]).stream,
        { which: () => "/bin/ls" },
      );
    } finally {
      console.log = origLog;
      (process.stdout as unknown as { write: unknown }).write = origWrite;
    }
    const text = logged.join("\n");
    // 路径行与说明行是**两行**（不是一条长文本顶满终端宽度）
    expect(text).toMatch(/config\.json[^\n]*already exists\.\n[^\n]*Re-running init REWRITES it/);
    // 首行带 warn 符号：整段输出的视觉语法是"每行以符号开头"，断开一处就很突兀
    expect(text).toMatch(/^! .*config\.json already exists\.$/m);
    // 提问走 readline
    expect(written.join("")).toContain("(y/N)");
  });
});

describe("init 覆盖既有 config", () => {
  const originalHome = process.env.AGENT_EX_HOME;

  /**
   * 注入探测结果：**只找到 claude** ⇒ init 不会再问"用哪个 CLI"（答案已唯一），
   * 答案序列因此少一项。
   *
   * 不注入的话，init 的问答流程会随"本机装了几个 CLI"变化 ⇒ 测试变成
   * "这台机器恰好装了 X"的巧合（同 §9 的 PATH 巧合）。
   */
  const onlyClaude = { which: (n: string) => (n === "claude" ? "/bin/ls" : null) };

  afterEach(() => {
    if (originalHome === undefined) delete process.env.AGENT_EX_HOME;
    else process.env.AGENT_EX_HOME = originalHome;
  });

  it("在写盘前问一次，覆盖前会先展示将要发生的变化", async () => {
    const home = join(dir, "home");
    seedExisting(home);
    process.env.AGENT_EX_HOME = home;

    // 答：确认继续 / bin / profile / preset / 用检测到的key / 跳过webhook / timeout / 同意变更
    const out: string[] = [];
    const origLog = console.log;
    console.log = (...a: unknown[]) => { out.push(a.join(" ")); };
    try {
      await runInit(feeder(["y", "/bin/ls", "default", "minimax", "", "", "3600", "y"]).stream, onlyClaude);
    } finally {
      console.log = origLog;
    }
    const text = out.join("\n");
    // 变更预告：逐项列出丢失与改写
    expect(text).toContain("profiles.ds-v4");
    expect(text).toContain("notify.dry_run");
    expect(text).toMatch(/Removed|Rewritten/);
  });

  it("用户拒绝变更时不写盘、旧 config 原封不动、且不产生备份", async () => {
    const home = join(dir, "home");
    seedExisting(home);
    process.env.AGENT_EX_HOME = home;

    const origLog = console.log;
    console.log = () => {};
    try {
      await runInit(feeder(["y", "/bin/ls", "default", "minimax", "", "", "3600", "n"]).stream, onlyClaude);
    } finally {
      console.log = origLog;
    }
    const cfg = readCfg(home);
    expect(Object.keys(cfg.profiles).sort()).toEqual(["ds-v4", "minimax-3"]);
    expect(cfg.notify.dry_run).toBe(false);
    expect(cfg.notify.keyword).toBe("agent-flow-ex");
    expect(cfg.defaults.timeout_sec).toBe(5400);
    // 没写盘 ⇒ 不该有备份文件
    expect(readdirSync(home).filter((f) => f.includes(".bak"))).toEqual([]);
  });

  it("同意变更时先备份旧 config，再写新 config", async () => {
    const home = join(dir, "home");
    seedExisting(home);
    process.env.AGENT_EX_HOME = home;

    const origLog = console.log;
    console.log = () => {};
    try {
      await runInit(feeder(["y", "/bin/ls", "default", "minimax", "", "", "3600", "y"]).stream, onlyClaude);
    } finally {
      console.log = origLog;
    }
    const baks = readdirSync(home).filter((f) => f.startsWith("config.json.bak."));
    expect(baks.length).toBe(1);
    // 备份里是旧内容（2 个 profile、dry_run=false）
    const bak = JSON.parse(readFileSync(join(home, baks[0]), "utf8"));
    expect(Object.keys(bak.profiles).sort()).toEqual(["ds-v4", "minimax-3"]);
    expect(bak.notify.dry_run).toBe(false);
    // 新 config 已生效
    expect(Object.keys(readCfg(home).profiles)).toEqual(["default"]);
  });

  it("配置非法时不写盘（先校验后落盘），旧 config 不受影响", async () => {
    const home = join(dir, "home");
    seedExisting(home);
    process.env.AGENT_EX_HOME = home;

    const origLog = console.log;
    const origErr = console.error;
    const errs: string[] = [];
    console.log = () => {};
    console.error = (...a: unknown[]) => { errs.push(a.join(" ")); };
    let exitCode: number | undefined;
    const origExit = process.exit;
    process.exit = ((c?: number) => { exitCode = c; throw new Error("__exit__"); }) as never;
    try {
      await runInit(feeder(["y", "/definitely/not/a/binary", "default", "minimax", "", "", "3600", "y"]).stream, onlyClaude);
    } catch (e) {
      if ((e as Error).message !== "__exit__") throw e;
    } finally {
      process.exit = origExit;
      console.log = origLog;
      console.error = origErr;
    }
    expect(exitCode).toBe(1);
    expect(errs.join("\n")).toMatch(/nothing written/);
    // 旧 config 完好
    expect(Object.keys(readCfg(home).profiles).sort()).toEqual(["ds-v4", "minimax-3"]);
    expect(readCfg(home).notify.dry_run).toBe(false);
  });
});

/**
 * 零 CLI 的兜底（spec §5.1 / D6）。
 *
 * 钉的是「新机器上不用先手工装 CLI」这条链路：探测不到 claude / opencode 时，init 必须给出
 * 「我帮你下 opencode」的出路，而不是只问一个用户答不上来的绝对路径。
 *
 * 全部用 stub installer —— 这里断言的是**交互与配置**，真实下载在 bootstrap.test.ts
 * 与人工实测里（2026-11-26：5.0s / 174MB / npmmirror 命中）。
 */
describe("init 的 opencode 自举（零 CLI）", () => {
  const originalHome = process.env.AGENT_EX_HOME;
  afterEach(() => {
    if (originalHome === undefined) delete process.env.AGENT_EX_HOME;
    else process.env.AGENT_EX_HOME = originalHome;
  });

  /** 静音 init 的长输出并收集它（断言里要查"有没有问绝对路径"这类事实）。 */
  function silence(): { out: string[]; restore: () => void } {
    const origLog = console.log;
    const origErr = console.error;
    const out: string[] = [];
    console.log = (...a: unknown[]) => { out.push(a.join(" ")); };
    console.error = (...a: unknown[]) => { out.push(a.join(" ")); };
    return { out, restore: () => { console.log = origLog; console.error = origErr; } };
  }

  /** 拦截 process.exit（返回收集到的退出码），否则 runInit 的分支会直接杀掉测试进程。 */
  function trapExit(): { codes: (number | undefined)[]; restore: () => void } {
    const orig = process.exit;
    const codes: (number | undefined)[] = [];
    process.exit = ((c?: number) => { codes.push(c); throw new Error("__exit__"); }) as never;
    return { codes, restore: () => { process.exit = orig; } };
  }

  function stubInstaller(calls: { home: string }[] = []) {
    return async (o: { home: string }) => {
      calls.push({ home: o.home });
      return { ok: true as const, bin: "/bin/ls", version: "1.19.6", reused: false };
    };
  }

  it("选 1 并确认下载后：直接用自举出的 bin，不再问绝对路径", async () => {
    const home = join(dir, "boot-download");
    process.env.AGENT_EX_HOME = home;
    const calls: { home: string }[] = [];
    const s = silence();
    try {
      // Which?=1 / Download?=y / zen=(默认) / profile=(默认) / webhook=(跳过) / timeout=(默认)
      await runInit(feeder(["1", "y", "", "", "", ""]).stream, {
        which: () => null,
        installer: stubInstaller(calls),
      });
    } finally {
      s.restore();
    }

    expect(calls).toHaveLength(1);
    const cfg = readCfg(home);
    expect(cfg.executors.opencode.bin).toBe("/bin/ls");
    expect(cfg.profiles["opencode-zen-free"]).toMatchObject({ executor: "opencode", cost: "free" });
    expect(cfg.defaults.profile).toBe("opencode-zen-free");
    // 已经拿到确切路径，再问一遍就是让用户抄一次刚打印出来的东西
    expect(s.out.join("\n")).not.toMatch(/Absolute path to/);
  });

  it("选 1 但下载确认直接回车（默认 N）→ 退回手动输路径，一个字节都不下", async () => {
    const home = join(dir, "boot-decline");
    process.env.AGENT_EX_HOME = home;
    const calls: { home: string }[] = [];
    const s = silence();
    try {
      // Which?=1 / Download?=(回车=N) / CLI=opencode / path=/bin/ls / 其余默认
      await runInit(feeder(["1", "", "opencode", "/bin/ls", "", "", "", ""]).stream, {
        which: () => null,
        installer: stubInstaller(calls),
      });
    } finally {
      s.restore();
    }

    expect(calls).toHaveLength(0);
    expect(readCfg(home).executors.opencode.bin).toBe("/bin/ls");
  });

  it("选 3 直接退出，不写 config", async () => {
    const home = join(dir, "boot-quit");
    process.env.AGENT_EX_HOME = home;
    const s = silence();
    const e = trapExit();
    try {
      await expect(runInit(feeder(["3"]).stream, { which: () => null })).rejects.toThrow("__exit__");
    } finally {
      e.restore();
      s.restore();
    }

    expect(e.codes).toEqual([1]);
    expect(existsSync(join(home, "config.json"))).toBe(false);
  });

  it("自举失败：打印每个源的尾部并退出，不留半成品配置", async () => {
    const home = join(dir, "boot-fail");
    process.env.AGENT_EX_HOME = home;
    const s = silence();
    const e = trapExit();
    try {
      await expect(
        runInit(feeder(["1", "y"]).stream, {
          which: () => null,
          installer: async () => ({
            ok: false as const,
            code: "install_failed",
            detail: "could not install opencode 1.19.6 from any registry",
            attempts: [
              { registry: "https://registry.npmmirror.com", tail: "ECONNRESET" },
              { registry: "https://registry.npmjs.org", tail: "ETIMEDOUT" },
            ],
          }),
        }),
      ).rejects.toThrow("__exit__");
    } finally {
      e.restore();
      s.restore();
    }

    expect(e.codes).toEqual([1]);
    // 只说"失败了"等于让用户自己猜是网络、镜像还是权限
    expect(s.out.join("\n")).toContain("ETIMEDOUT");
    expect(existsSync(join(home, "config.json"))).toBe(false);
  });

  it("--yes 单独跑不下载：exit 2 并给出可复制的那条命令", async () => {
    const home = join(dir, "boot-yes");
    process.env.AGENT_EX_HOME = home;
    const calls: { home: string }[] = [];
    const s = silence();
    const e = trapExit();
    try {
      await expect(
        runInit(new PassThrough(), { yes: true, which: () => null, installer: stubInstaller(calls) }),
      ).rejects.toThrow("__exit__");
    } finally {
      e.restore();
      s.restore();
    }

    expect(e.codes).toEqual([2]);
    expect(calls).toHaveLength(0); // 174MB 不能因为"接受默认"就悄悄下
    expect(s.out.join("\n")).toContain("--download-opencode");
    // 钉**当前包版本**而不是 @latest：这条命令是这个进程打印的，npx 拉到更新版本
    // 可能写出这份代码不认识的 config —— 与 submit 的 next_command 同一口径。
    expect(s.out.join("\n")).toContain(`npx agent-ex-mcp@${packageVersion()} init --yes --download-opencode`);
    expect(s.out.join("\n")).not.toContain("@latest");
    expect(existsSync(join(home, "config.json"))).toBe(false);
  });

  it("--yes --download-opencode：完全不读 stdin 也能写出配置（AI 代跑的那条路）", async () => {
    const home = join(dir, "boot-yes-download");
    process.env.AGENT_EX_HOME = home;
    const calls: { home: string }[] = [];
    const s = silence();
    try {
      // 刻意**不接 feeder**：给一个没人写过的流。只要 runInit 还建 readline 并问了任何问题，
      // 这个 await 就永远不返回（用例超时）—— 这正是"零终端"的可证伪断言。
      await runInit(new PassThrough(), {
        yes: true,
        downloadOpencode: true,
        which: () => null,
        installer: stubInstaller(calls),
      });
    } finally {
      s.restore();
    }

    expect(calls).toHaveLength(1);
    const cfg = readCfg(home);
    expect(cfg.executors.opencode.bin).toBe("/bin/ls");
    expect(cfg.profiles["opencode-zen-free"].cost).toBe("free");
  });

  it("--yes 重跑已有 config：确认类问题按 yes（覆盖写，符合 flag 的字面语义）", async () => {
    const home = join(dir, "boot-yes-overwrite");
    seedExisting(home);
    process.env.AGENT_EX_HOME = home;
    const s = silence();
    try {
      await runInit(new PassThrough(), {
        yes: true,
        which: (n) => (n === "opencode" ? "/bin/ls" : null),
      });
    } finally {
      s.restore();
    }

    // 旧的两个 profile 被覆盖 —— --yes 就是"不要再问我"
    expect(Object.keys(readCfg(home).profiles)).toEqual(["opencode-zen-free"]);
  });
});
