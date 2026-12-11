import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { getExecutor } from "../src/executors/types.js";
import { opencodeLogPath, parseErrorLogLine, resolveExtraFlags, buildResolvedArgv, decideStandalone } from "../src/executors/opencode.js";

const here = join(fileURLToPath(import.meta.url), "..");
// fixture = opencode v1.18.33 `opencode run --format json --auto` 的真实 stdout 裁剪（2026-10-08）。
const lines = readFileSync(join(here, "fixtures/opencode-events.jsonl"), "utf8").split("\n").filter(Boolean);

describe("opencode executor", () => {
  const ex = getExecutor("opencode");

  it("extracts sessionID from step_start", () => {
    expect(ex.parseEvent(lines[0])?.sessionId).toBe("ses_sample0000001");
  });

  it("extracts text (整段快照) as assistantText", () => {
    const ev = ex.parseEvent(lines[3]);
    expect(ev?.assistantText).toBe("DONEPONG");
    expect(ev?.sessionId).toBe("ses_sample0000001");
  });

  it("extracts tool name from part.tool; file 为 null（bash 无 filePath）", () => {
    expect(ex.parseEvent(lines[1])?.toolUse).toEqual({ name: "bash", file: null });
  });

  it("extracts tool filePath from part.state.input（真实路径）", () => {
    expect(ex.parseEvent(lines[7])?.toolUse).toEqual({ name: "write", file: "/tmp/x.ts" });
  });

  it("step_finish 不产出 result（真实事件无 text；产出空 result 会把成功任务判成 failed）", () => {
    for (const i of [2, 4]) {
      const ev = ex.parseEvent(lines[i]);
      expect(ev?.result).toBeUndefined();
      expect(ev?.sessionId).toBe("ses_sample0000001");
    }
  });

  it("error 从 error.data.message 取文案，isError=true", () => {
    const ev = ex.parseEvent(lines[5]);
    expect(ev?.result?.isError).toBe(true);
    expect(ev?.result?.subtype).toBe("error");
    expect(ev?.result?.text).toBe("Unexpected server error. Check server logs for details.");
    expect(ev?.quotaWarning).toBeUndefined();
  });

  it("error 带 statusCode=429 时映射 quotaWarning（真实捕获的 minimax 配额耗尽事件）", () => {
    const ev = ex.parseEvent(lines[6]);
    expect(ev?.result?.isError).toBe(true);
    expect(ev?.quotaWarning?.status).toBe(429);
    expect(ev?.quotaWarning?.message).toContain("Token Plan 用量上限");
    // 真实 message 是完整长句（带平台错误码），飞书告警直接用它，不能被截断成关键词。
    expect(ev?.result?.text).toContain("(2067)");
    expect(ev?.sessionId).toBe("ses_sample0000003");
  });

  it("ignores non-json line", () => {
    expect(ex.parseEvent("not-json-line")).toBeNull();
  });

  // 2026-11-24 回归：opencode 免费档额度耗尽时的真实措辞是
  // `AI_APICallError: Free usage limit reached.`——旧正则只认 "rate limit"/"exceeded" ⇒ 匹配不上
  // ⇒ 连配额告警卡都不推（见 src/executors/quota.ts）。
  it("opencode 免费档额度耗尽的措辞（usage limit / reached）也映射 quotaWarning", () => {
    const ev = ex.parseEvent(JSON.stringify({
      type: "error",
      error: {
        name: "AI_APICallError",
        data: { message: "AI_APICallError: Free usage limit reached. Free models work in OpenCode" },
      },
    }));
    expect(ev?.result?.isError).toBe(true);
    expect(ev?.quotaWarning?.message).toContain("Free usage limit reached");
  });

  // 2026-12-09 真实样本（task_mxg0dvru_5ee6f0，opencode 2.4.4 免费池耗尽，跑了 14 分钟后撞上）。
  // 与上一条的区别：2.x 的状态码是**扁平的 `error.status`**，不在 `error.data` 下 ⇒ 旧实现只能靠
  // 措辞兜底；措辞一变（或本地化）状态码就丢了。
  it("2.x 扁平 error.status=429 能取出状态码（不再只靠措辞兜底）", () => {
    const ev = ex.parseEvent(JSON.stringify({
      type: "error",
      sessionID: "ses_da591490effer6fcw0zUdnNtDO",
      error: {
        type: "provider.free-limit",
        message: "Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models.",
        status: 429,
        response: { body: "{\"type\":\"error\",\"error\":{\"type\":\"FreeUsageLimitError\"}}" },
        retryAfterMs: 47599000,
      },
    }));
    expect(ev?.result?.isError).toBe(true);
    expect(ev?.result?.text).toContain("Free usage limit reached");
    expect(ev?.quotaWarning?.status).toBe(429);
    // 卡片文案要用：错误种类说明「哪一类额度」，retryAfterMs 说明「多久后恢复」。
    expect(ev?.quotaWarning?.kind).toBe("provider.free-limit");
    expect(ev?.quotaWarning?.retryAfterMs).toBe(47599000);
  });

  it("retryAfterMs 非正/非数字时不带出去（别用 0 让文案算出「0 秒后恢复」）", () => {
    const ev = ex.parseEvent(JSON.stringify({
      type: "error",
      error: { type: "provider.rate-limit", status: 429, message: "rate limit exceeded", retryAfterMs: 0 },
    }));
    expect(ev?.quotaWarning?.status).toBe(429);
    expect(ev?.quotaWarning?.retryAfterMs).toBeUndefined();
  });

  it("builds first-run command: opencode run --format json + extra flags，且不含 --prompt", () => {
    const cmd = ex.buildCommand("/usr/local/bin/opencode", ["--auto"]);
    expect(cmd[0]).toBe("/usr/local/bin/opencode");
    expect(cmd[1]).toBe("run");
    expect(cmd).toContain("--format");
    expect(cmd).toContain("json");
    expect(cmd).toContain("--auto");
    // prompt 走 stdin；`--prompt` 不是 run 的合法参数（传了会打 help 并 exit 1）。
    expect(cmd).not.toContain("--prompt");
  });

  it("builds resume command with --session sid (not -c latest)", () => {
    const cmd = ex.buildCommand("/usr/local/bin/opencode", [], "ses_abc");
    expect(cmd).toContain("--session");
    expect(cmd).toContain("ses_abc");
  });

  // 2026-10-08 e2e 回归：spawn 会补一个 argv[0]=bin 并把本数组接在后面，bin 于是被夹带成
  // `run` 的第一个位置参数（= message），opencode 直接打 help、exit 1。runner 靠 slice(1) 规避，
  // 这里锁死「[0] 是 bin、[1] 是 run」这个前提。
  it("argv 恰为 [bin, run, ...]：bin 只在 [0]，不会重复", () => {
    const bin = "/usr/local/bin/opencode";
    expect(ex.buildCommand(bin, ["--auto"])).toEqual([bin, "run", "--format", "json", "--auto"]);
    expect(ex.buildCommand(bin, ["--auto"], "ses_abc")).toEqual([bin, "run", "--session", "ses_abc", "--format", "json", "--auto"]);
  });
});

/**
 * v1.19.6 校准样本（2026-11-26 实测）。
 *
 * 为什么单独钉一份：`parseEvent` 原本只按 v1.18.33 校准（上面那份 fixture），而自举装的
 * 是 1.19.6（`src/opencode-runtime.ts` 的 `OPENCODE_VERSION`）——事件字段若漂移，表现是
 * **任务报告静默缺工具明细**（解析返回 null，不报错）。
 *
 * 这份样本是「一次真写文件的 run」的原始 stdout 裁剪：step_start → tool_use(write) →
 * step_finish → step_start → text → step_finish。逐行比对过 1.18.33：顶层字段
 * （part/sessionID/timestamp/type）与 part 内层字段同构，只多出解析器忽略的 `snapshot`。
 */
describe("opencode executor — v1.19.6 校准样本", () => {
  const ex = getExecutor("opencode");
  const l191 = readFileSync(join(here, "fixtures/opencode-events-1.19.6.jsonl"), "utf8").split("\n").filter(Boolean);

  it("样本非空且覆盖 step_start / tool_use / text / step_finish", () => {
    const types = l191.map((l) => JSON.parse(l).type);
    expect(types).toEqual(["step_start", "tool_use", "step_finish", "step_start", "text", "step_finish"]);
  });

  it("step_start 仍带 sessionID", () => {
    expect(ex.parseEvent(l191[0])?.sessionId).toBe("ses_sample0000001");
  });

  it("tool_use 的 filePath 仍从 part.state.input 取到（1.19.6 同构）", () => {
    expect(ex.parseEvent(l191[1])?.toolUse).toEqual({ name: "write", file: "/tmp/probe.txt" });
  });

  it("text 仍是整段快照，作 assistantText", () => {
    const ev = ex.parseEvent(l191[4]);
    expect(ev?.assistantText).toBe("Done.");
    expect(ev?.sessionId).toBe("ses_sample0000001");
  });

  it("step_finish 不产出 result（否则成功任务会被判成 failed）", () => {
    for (const i of [2, 5]) {
      const ev = ex.parseEvent(l191[i]);
      expect(ev?.result).toBeUndefined();
      expect(ev?.sessionId).toBe("ses_sample0000001");
    }
  });
});

/**
 * v2.4.4 校准样本（2026-12-04 真机实测，一次真写文件的 run）。
 *
 * 与 1.19.6 的差别全在 tool_use 的形状：2.x 把工具参数拍平成 `part.state.input.path`，
 * 而 1.x 是 `input.filePath`。解析器只认 filePath 时，任务能正常完成、事件也能解析，
 * 唯独 `files_changed` 永远是空数组 —— 真机验证就是这么发现的（文件已创建，清单为空），
 * 单测里没有任何样本能暴露它，因为旧 fixture 全是 1.x 的。
 */
describe("opencode executor — v2.4.4 校准样本", () => {
  const ex = getExecutor("opencode");
  const l244 = readFileSync(join(here, "fixtures/opencode-events-2.4.4.jsonl"), "utf8").split("\n").filter(Boolean);

  it("样本非空且覆盖 step_start / tool_use / text / step_finish", () => {
    const types = l244.map((l) => JSON.parse(l).type);
    expect(types).toEqual([
      "step_start", "tool_use", "step_finish",
      "step_start", "tool_use", "step_finish",
      "step_start", "text", "step_finish",
    ]);
  });

  it("write 的路径从 part.state.input.path 取到（2.x 的字段名）", () => {
    // 这条会在「只认 filePath」时变红：file 变成 null，files_changed 又回到"永远为空"。
    expect(ex.parseEvent(l244[1])?.toolUse).toEqual({
      name: "write",
      file: "/tmp/ocprobe-real/probe-2x.txt",
    });
  });

  it("shell 的 command 不会被误当成文件路径", () => {
    const ev = ex.parseEvent(l244[4]);
    expect(ev?.toolUse).toEqual({ name: "shell", file: null });
  });

  it("text 仍是整段快照，sessionID 在顶层", () => {
    const ev = ex.parseEvent(l244[7]);
    expect(ev?.assistantText).toContain("DONE");
    expect(ev?.sessionId).toBe("ses_dbfd91758ffevZWhtDURy52gkp");
  });
});

// ── v2.5.1 校准样本（2026-12-11 真机实测：write → edit → shell×2 → text） ──
/**
 * 2026-12-11 把本机 opencode 升到 2.5.1 后取得的样本。同样钉 `part.state.input.path`：
 * 2.5.1 没有改变路径字段的位置，所以它和 2.4.4 同构、可以直接在册。
 *
 * 额外覆盖了 `edit`：2.4.4 的样本只有 write / shell，而 edit 是改文件的主力工具 ——
 * 它一旦取不到路径，`files_changed` 会漏掉最该报的那一类改动。
 */
describe("opencode executor — v2.5.1 校准样本", () => {
  const ex = getExecutor("opencode");
  const l251 = readFileSync(join(here, "fixtures/opencode-events-2.5.1.jsonl"), "utf8").split("\n").filter(Boolean);

  it("样本覆盖 step_start / tool_use(write,edit,shell) / text / step_finish", () => {
    expect(l251.map((l) => {
      const d = JSON.parse(l);
      return d.part?.tool ? `tool_use:${d.part.tool}` : d.type;
    })).toEqual([
      "step_start", "tool_use:write", "step_finish",
      "step_start", "tool_use:edit", "step_finish",
      "step_start", "tool_use:shell", "step_finish",
      "step_start", "tool_use:shell", "step_finish",
      "step_start", "text", "step_finish",
    ]);
  });

  it("write 与 edit 的路径都从 part.state.input.path 取到", () => {
    expect(ex.parseEvent(l251[1])?.toolUse).toEqual({
      name: "write",
      file: "/private/tmp/oc2-cal-2HMOzN/calibration.txt",
    });
    expect(ex.parseEvent(l251[4])?.toolUse).toEqual({
      name: "edit",
      file: "/private/tmp/oc2-cal-2HMOzN/calibration.txt",
    });
  });

  it("shell 的 workdir / command 不会被误当成文件路径", () => {
    // 2.5.1 的 shell 事件带 workdir（绝对路径）——只看"像路径"就会把它写进 files_changed。
    expect(ex.parseEvent(l251[7])?.toolUse).toEqual({ name: "shell", file: null });
    expect(ex.parseEvent(l251[10])?.toolUse).toEqual({ name: "shell", file: null });
  });

  it("text 与 sessionID 的位置与 2.4.4 一致", () => {
    const ev = ex.parseEvent(l251[13]);
    expect(ev?.assistantText).toContain("calibration.txt");
    expect(ev?.sessionId).toBe("ses_d9bf266bfffetDKdZI1upREKuv");
  });
});

// ── v2.4.4 的错误路径（2026-12-05 真机实测：指向坏 endpoint 的一次真实失败） ──
/**
 * 1.x 额度耗尽时 stdout 一个字都没有，只能靠厂商日志（见下一节）。
 * 2.x 反过来了：错误直接以 `type:"error"` 事件走 stdout；日志行则三重不匹配 ——
 * `message="Failed to drain Session"`（不是 stream error）、`sessionID=`（不是 session.id）、
 * 文案在 `cause=`（不是 error.error）。也就是「日志通道失效、stdout 通道补上」。
 *
 * 两条都要钉住：少了前者，2.x 的配额耗尽又退回「静默等到超时」；
 * 少了后者，有人"顺手放宽"日志匹配就会误伤 1.x 那些无害的 `Failed to fetch models.dev`
 * （实测 163 行，全都是 level=ERROR）。
 */
describe("opencode executor — v2.4.4 错误路径", () => {
  const ex = getExecutor("opencode");
  const errLines = readFileSync(join(here, "fixtures/opencode-events-2.4.4-error.jsonl"), "utf8")
    .split("\n").filter(Boolean);

  it("样本是真实失败：step_start → retry → retry → error", () => {
    expect(errLines.map((l) => JSON.parse(l).type)).toEqual(["step_start", "retry", "retry", "error"]);
  });

  it("error 事件产出 isError 终态与完整文案（2.x 下这是配额的唯一可见通道）", () => {
    // 变红条件：error 分支回退成「只认 error.data.message」而漏掉扁平的 error.message。
    expect(ex.parseEvent(errLines[3])?.result).toEqual({
      text: "ECONNREFUSED: Unable to connect. Is the computer able to access the url?",
      isError: true,
      subtype: "error",
    });
  });

  it("retry 事件不产出 result（否则会被当成终态，抢在真正的 error 之前）", () => {
    expect(ex.parseEvent(errLines[1])).toEqual({ sessionId: "ses_dbaecf759ffexM8zPf87UcG6Jz" });
  });

  it("配额措辞走同一个 error 事件时命中告警", () => {
    // 形态按实测事件构造，文案取自 2.4.4 二进制里的错误映射表
    // （`"Free usage limit reached. Connect a provider or subscribe to OpenCode Go…"`）——
    // 与 1.x 的 "Free usage limit reached." 只差后半句，`/usage limit/i` 两边都命中。
    // ❓ 未实测：本地无法按需耗尽免费额度，这里只钉住「文案认得出」，不声称端到端验过。
    const ev = ex.parseEvent(JSON.stringify({
      type: "error",
      sessionID: "ses_quota",
      error: {
        type: "provider.response",
        message: "Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models.",
      },
    }));
    expect(ev?.result?.isError).toBe(true);
    expect(ev?.quotaWarning?.message).toContain("usage limit reached");
  });

  it("2.x 的 ERROR 日志行不被当成任务错误（失效而非误伤）", () => {
    // 真实样本（2026-12-05 那次失败）：连 session 字段都没有，文案在 cause=
    const real = 'timestamp=2026-12-05T07:21:31.629Z level=ERROR run=abbc9347 '
      + 'message="Failed to drain Session" cause="AI.Error: ECONNREFUSED"';
    expect(parseErrorLogLine(real, "ses_dbaecf759ffexM8zPf87UcG6Jz")).toBeNull();
    // 就算消息模板将来又变回 stream error，2.x 写的是 sessionID= 而不是 session.id=
    // ⇒ 仍然不命中。这是一条**有意的绊线**：真要支持 2.x 的日志通道，先回来改这里，
    // 顺手把匹配放宽成「任意 level=ERROR」的话，1.x 那 163 行 `Failed to fetch models.dev`
    // 会被判成任务失败。
    const shifted = 'timestamp=2026-12-05T07:21:31.629Z level=ERROR run=x '
      + 'message="stream error" sessionID=ses_abc error.error="boom"';
    expect(parseErrorLogLine(shifted, "ses_abc")).toBeNull();
  });
});

// ── 外部日志错误（2026-12-02 事故：免费档额度耗尽只在厂商日志里，stdout 一个字没有） ──
// 这些用例钉住两件事：① 解析不靠措辞，靠「level=ERROR + stream error + session.id」；
// ② watcher 从文件末尾开始，**不重放**启动前已有的错误行（否则续跑任务会被上一轮的错误杀掉）。
describe("opencode 外部日志错误", () => {
  const logLine = (session: string, body: string) =>
    `timestamp=2026-12-02T03:41:49.427Z level=ERROR run=1deeb6a7 message="stream error" providerID=opencode ` +
    `modelID=mimo-v2.6-flash-free session.id=${session} small=false agent=build mode=primary ${body}`;

  it("扁平编码：error.error=\"...\"（2026-11 免费档的真实形态）", () => {
    expect(parseErrorLogLine(
      logLine("ses_abc", 'error.error="AI_APICallError: Free usage limit reached. Free models work in OpenCode"'),
      "ses_abc",
    )).toBe("AI_APICallError: Free usage limit reached. Free models work in OpenCode");
  });

  it("结构化编码：error.error.message= + error.error.type=（2026-08 起并存的另一种写法）", () => {
    expect(parseErrorLogLine(
      logLine("ses_abc", 'error.error.message="Streaming response failed: [502] Network connection lost." error.error.type=server_error'),
      "ses_abc",
    )).toBe("Streaming response failed: [502] Network connection lost.");
  });

  it("只认本 session：并发任务交错写同一个日志，错误不能串味", () => {
    expect(parseErrorLogLine(logLine("ses_other", 'error.error="Free usage limit reached."'), "ses_abc")).toBeNull();
  });

  it("session 前缀相似不算命中（ses_abc vs ses_abcd）", () => {
    expect(parseErrorLogLine(logLine("ses_abcd", 'error.error="boom"'), "ses_abc")).toBeNull();
  });

  it("非 ERROR 行 / 非 stream error 行不认（日志里还有 loop/stream/tracking 等大量 INFO）", () => {
    const info = 'timestamp=2026-12-02T03:41:35.077Z level=INFO run=1deeb6a7 message=stream providerID=opencode session.id=ses_abc';
    expect(parseErrorLogLine(info, "ses_abc")).toBeNull();
    expect(parseErrorLogLine(
      'timestamp=2026-12-02T03:41:35.077Z level=ERROR run=1deeb6a7 message="tool error" session.id=ses_abc error.error="x"',
      "ses_abc",
    )).toBeNull();
  });

  it("有错误事件但捞不到文案（字段编码又变了）仍要报，不能退回沉默", () => {
    expect(parseErrorLogLine(logLine("ses_abc", "error.error.type=server_error"), "ses_abc"))
      .toBe("stream error (opencode log carried no error message)");
  });

  it("日志路径从 worker 的 env 推（profile 可给 worker 单独的 XDG_DATA_HOME）", () => {
    expect(opencodeLogPath({ XDG_DATA_HOME: "/custom/data" })).toBe("/custom/data/opencode/log/opencode.log");
    expect(opencodeLogPath({ HOME: "/home/u" })).toBe("/home/u/.local/share/opencode/log/opencode.log");
  });

  it("日志路径从 worker 的 env 推（profile 可给 worker 单独的 XDG_DATA_HOME）", () => {
    expect(opencodeLogPath({ XDG_DATA_HOME: "/custom/data" })).toBe("/custom/data/opencode/log/opencode.log");
    expect(opencodeLogPath({ HOME: "/home/u" })).toBe("/home/u/.local/share/opencode/log/opencode.log");
  });

  it("watcher：从文件末尾开始，启动前已有的错误不重放；新追加的才回调", async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const root = mkdtempSync(join(tmpdir(), "afex-opencode-log-"));
    const prevXdg = process.env.XDG_DATA_HOME;
    try {
      process.env.XDG_DATA_HOME = root;
      const file = opencodeLogPath();
      expect(file).toBe(join(root, "opencode", "log", "opencode.log"));
      mkdirSync(join(root, "opencode", "log"), { recursive: true });
      // 上一轮 attempt 的错误已经在文件里
      writeFileSync(file, logLine("ses_abc", 'error.error="AI_APICallError: Free usage limit reached."') + "\n");

      const seen: string[] = [];
      const stop = getExecutor("opencode").watchExternalErrors!({
        sessionId: "ses_abc",
        onError: (m) => seen.push(m),
        env: process.env,
      });
      expect(stop).toBeTypeOf("function");

      // 启动之后再写一条（真实时序：错误总在第一行 stdout 之后才出现）
      appendFileSync(file, logLine("ses_abc", 'error.error="AI_APICallError: Free usage limit reached. (2nd)"') + "\n");
      const deadline = Date.now() + 4000;
      while (!seen.length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
      stop!();
      expect(seen).toHaveLength(1);
      expect(seen[0]).toContain("(2nd)");
    } finally {
      if (prevXdg === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = prevXdg;
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// ── compat 的 argv 落点（spec §6.4）：决策只经由 extra_flags 这一个既有通道进 argv ──

describe("resolveExtraFlags：--standalone 的去重与互斥", () => {
  it("standalone=false ⇒ 原样返回（不改用户的 flags）", () => {
    expect(resolveExtraFlags(["--auto"], false)).toEqual({ flags: ["--auto"], suppressedByServer: false });
  });

  it("standalone=true ⇒ 末尾追加一次", () => {
    expect(resolveExtraFlags(["--auto"], true)).toEqual({ flags: ["--auto", "--standalone"], suppressedByServer: false });
  });

  it("用户手写过 --standalone ⇒ 剔除后只追加一次（不重复）", () => {
    expect(resolveExtraFlags(["--auto", "--standalone"], true).flags).toEqual(["--auto", "--standalone"]);
    expect(resolveExtraFlags(["--standalone", "--auto"], true).flags).toEqual(["--auto", "--standalone"]);
  });

  it("--standalone=* 形式同样剔除（1.x 不认任何形式）", () => {
    expect(resolveExtraFlags(["--standalone=false", "--auto"], false).flags).toEqual(["--auto"]);
    expect(resolveExtraFlags(["--standalone=<bool>"], true).flags).toEqual(["--standalone"]);
  });

  it("standalone=false 时用户写的 --standalone 也必须剔除（否则 1.x 仍 exit 1）", () => {
    expect(resolveExtraFlags(["--auto", "--standalone"], false).flags).toEqual(["--auto"]);
  });

  it("extra_flags 里有 --server ⇒ 不追加并标记（2.x 实测两者互斥：cannot be combined）", () => {
    const r = resolveExtraFlags(["--server", "http://x"], true);
    expect(r.flags).toEqual(["--server", "http://x"]);
    expect(r.suppressedByServer).toBe(true);
    expect(resolveExtraFlags(["--server=http://x"], true).suppressedByServer).toBe(true);
  });
});

describe("buildResolvedArgv：决策落成 argv", () => {
  const bin = "/usr/local/bin/opencode";

  it("auto + 探到 v1 ⇒ argv 与改造前逐字相同（回归承诺）", () => {
    expect(buildResolvedArgv({ bin, compat: "auto", probed: "v1", extraFlags: ["--auto"] }))
      .toEqual([bin, "run", "--format", "json", "--auto"]);
  });

  it("续跑时 --session 的位置不变", () => {
    expect(buildResolvedArgv({ bin, compat: "auto", probed: "v1", extraFlags: ["--auto"], resumeSessionId: "ses_1" }))
      .toEqual([bin, "run", "--session", "ses_1", "--format", "json", "--auto"]);
  });

  it("auto + 探到 v2 ⇒ 末尾恰好一个 --standalone", () => {
    expect(buildResolvedArgv({ bin, compat: "auto", probed: "v2", extraFlags: ["--auto"] }))
      .toEqual([bin, "run", "--format", "json", "--auto", "--standalone"]);
  });

  it("显式值不看 probed：v2 加、v1 不加", () => {
    expect(buildResolvedArgv({ bin, compat: "v2", probed: null, extraFlags: [] }))
      .toEqual([bin, "run", "--format", "json", "--standalone"]);
    expect(buildResolvedArgv({ bin, compat: "v1", probed: "v2", extraFlags: [] }))
      .toEqual([bin, "run", "--format", "json"]);
  });

  it("auto + 探测失败（probed=null）⇒ 不加（runner 会在探测失败时直接落 failed，这里只保证不误加）", () => {
    expect(buildResolvedArgv({ bin, compat: "auto", probed: null, extraFlags: ["--auto"] }))
      .toEqual([bin, "run", "--format", "json", "--auto"]);
  });

  it("有 --server ⇒ 即使探到 v2 也不加", () => {
    expect(buildResolvedArgv({ bin, compat: "auto", probed: "v2", extraFlags: ["--server", "http://x"] }))
      .toEqual([bin, "run", "--format", "json", "--server", "http://x"]);
  });
});

describe("decideStandalone：判定式只有这一份（spec §6.4）", () => {
  it("auto 看探测结果；显式值直接采用、不看探测结果", () => {
    expect(decideStandalone("v2", null)).toBe(true);
    expect(decideStandalone("v1", "v2")).toBe(false);   // 显式 v1 ⇒ 永不追加（哪怕探到 v2）
    expect(decideStandalone("auto", "v2")).toBe(true);
    expect(decideStandalone("auto", "v1")).toBe(false);
    expect(decideStandalone("auto", null)).toBe(false); // 探不出来不追加（探测失败已提前落终态）
  });

  it("生产路径（runner）与 buildResolvedArgv 共用它 —— 判定式在 src/ 里只出现一次", () => {
    const srcDir = join(here, "..", "src");
    const canonicalFile = join(srcDir, "executors", "opencode.ts");

    // 旧实现只读 opencode.ts，且用字面量正则匹配 —— 换个变量名/缩进、或把判定式抄到
    // runner.ts / doctor.ts 里都照样绿（评审 F1）。这里改成**全 src 扫描 + 剥注释 + 变量无关**。
    const stripComments = (s: string) =>
      s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");

    const walk = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
        const p = join(dir, e.name);
        return e.isDirectory() ? walk(p) : p.endsWith(".ts") ? [p] : [];
      });

    // 「把 compat / probed / verdict 比对到 "v1"/"v2" 字面量」= 又写了一份判定式。
    const reDerive = /(compat|probed|verdict)\s*(?:===|!==)\s*["'](v1|v2)["']/g;
    const offenders = walk(srcDir)
      .filter((f) => f !== canonicalFile)
      .flatMap((f) => {
        const hits = stripComments(readFileSync(f, "utf8")).match(reDerive) ?? [];
        return hits.map((h) => `${f.slice(srcDir.length + 1)}: ${h}`);
      });
    expect(offenders).toEqual([]);

    // 规范判定式确实在 decideStandalone 里（且只在这里 —— 上面那条已保证别处没有）
    const oc = stripComments(readFileSync(canonicalFile, "utf8"));
    expect(oc).toContain("compat === \"v2\"");
    expect(oc).toContain("probed === \"v2\"");

    // runner 必须调它，而不是自己再判一次（否则测试钉住的是死代码）
    const runner = stripComments(readFileSync(join(srcDir, "runner.ts"), "utf8"));
    expect(runner).toContain("decideStandalone(");
  });
});
