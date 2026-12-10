// L2 契约：用**真的** opencode 二进制验「探测 → 决策 → 体检」这一条链。
//
// 为什么不放进 `npm test`：单元与集成测试的整个前提是「不需要真 agent CLI」
// （tests/integration.test.ts 用 inline fake agent），而这里要下载并执行两版真 opencode。
// 所以它是**独立**的一层，CI 里是单独的 job（.github/workflows/ci.yml 的 opencode-contract）。
//
// 三层的分工（别混）：
//   L1  agent-ex 的逻辑 × Linux              — tests/，每次 CI 都跑，用替身替掉真 CLI
//   L2  agent-ex × 真 opencode 二进制 × Linux — 本脚本，每次 CI 都跑
//   L3  opencode 自己的真调用（要凭据/配额）   — 不在 CI
//
// 每版各断五条：
//   1. 装出来的确实是指定大版本（registry 镜像/包名错配会让它静默变成另一个 major，
//      那时后面四条全是在验另一个东西）；
//   2. doctor 在 compat=auto 下真的起子进程并给出「探测可用」；
//   3. probeCompat 的判定 = 该版该有的值（1.x 没有 --standalone、2.x 有）；
//   4. buildResolvedArgv 的 --standalone 只出现在 2.x，且用户手写的同名 flag 被剔重；
//   5. compat 被 pin 住时 doctor 不再探测（逃生舱语义）。
// 外加一个负控：bin 换成「exit 1」的桩，doctor 必须报 error —— 升级把二进制装坏时
// 要能一眼看出来，而不是等第一个任务超时。
//
// ⚠️ 顺序不是随便排的：**doctor 先跑**。它内部那次 probeCompat 才是本脚本里唯一一次
// 真 spawn；随后直接调 probeCompat 会命中模块缓存（键 = realpath(bin)），拿到的仍是
// 那一次真探测的结果。反过来（先直接探、后跑 doctor）会让 doctor 那次命中缓存
// ⇒ 看起来验了 doctor，实际一次子进程都没起。
//
// ⚠️ 本脚本**不验** argv 是否被真二进制接受：那需要真的跑一次任务（凭据 / 配额），
// 属于 L3。L2 到「判定与决策正确 + 体检链路能真起进程」为止。
//
// 用法（两个参数都是可执行的绝对路径）：
//   node scripts/contract-opencode.mjs <1.x-bin> <2.x-bin>
// 或：npm run contract:opencode -- <1.x-bin> <2.x-bin>
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const distUrl = (rel) => pathToFileURL(join(repoRoot, "dist", rel)).href;

const [binV1, binV2] = process.argv.slice(2);
if (!binV1 || !binV2) {
  console.error("usage: node scripts/contract-opencode.mjs <1.x-bin> <2.x-bin>");
  process.exit(2);
}
for (const [label, bin] of [["1.x", binV1], ["2.x", binV2]]) {
  if (!existsSync(bin)) {
    console.error(`FAIL: ${label} bin not found: ${bin}`);
    process.exit(2);
  }
}
if (!existsSync(join(repoRoot, "dist", "doctor.js"))) {
  console.error("FAIL: dist/ is missing — run `npm run build` first.");
  process.exit(2);
}

// 环境里的 compat 覆盖会让 doctor 整段跳过探测（那不是本脚本要测的路径），
// 开局清掉，免得本地 shell 或 CI 的偶发变量把结论换了来源。
// FEISHU_WEBHOOK_URL 也清：体检用的假 webhook 一律来自下面写入的临时 .env。
delete process.env.AGENT_EX_OPENCODE_COMPAT;
delete process.env.AGENT_EX_OPENCODE_PROBE_TIMEOUT_MS;
delete process.env.FEISHU_WEBHOOK_URL;

const { doctor } = await import(distUrl("doctor.js"));
const { probeCompat } = await import(distUrl("opencode-compat.js"));
const { buildResolvedArgv } = await import(distUrl("executors/opencode.js"));

const failures = [];
function check(cond, msg, detail) {
  if (cond) {
    console.log(`  ok    ${msg}`);
    return true;
  }
  failures.push(detail ? `${msg} — ${detail}` : msg);
  console.log(`  FAIL  ${msg}${detail ? `\n          ${detail}` : ""}`);
  return false;
}

/** 版本身份：`--version` 的合并输出（1.x 打在 stdout，2.x 也是 stdout，但别赌）。 */
function versionOutput(bin) {
  const r = spawnSync(bin, ["--version"], { encoding: "utf8", timeout: 120_000 });
  return `${r.stdout ?? ""}${r.stderr ?? ""}`.trim();
}

/**
 * 体检用的一次性 home：config.json 指向被测 bin，.env 里放一个**形状合法但不存在**的
 * webhook（体检只判「配没配」，不会真发；send 缺省 false）。
 */
function writeHome(tag, cfg) {
  const home = mkdtempSync(join(tmpdir(), `agent-ex-contract-${tag}-`));
  writeFileSync(join(home, "config.json"), JSON.stringify(cfg, null, 2) + "\n");
  writeFileSync(
    join(home, ".env"),
    "FEISHU_WEBHOOK_URL=https://open.feishu.cn/open-apis/bot/v2/hook/contract-only\n",
    { mode: 0o600 },
  );
  return home;
}

/**
 * 最小可体检配置：只用 opencode 一个 executor、一个 profile。
 * - `cost: "metered"`：避开「声明 free 但结构化判定不是 free」那条 warn（与本契约无关）；
 * - profile 的 env 空 ⇒ 没有 model 引用 ⇒ doctor 不会去跑 `models`（那是网络面，不属 L2）。
 */
function configFor(bin, compat) {
  return {
    executors: { opencode: { bin, extra_flags: ["--auto"], compat } },
    profiles: { contract: { executor: "opencode", env: {}, cost: "metered" } },
    notify: { feishu_webhook_url: "{env:FEISHU_WEBHOOK_URL}", dry_run: true, keyword: "agent-ex" },
    defaults: { profile: "contract", timeout_sec: 600 },
  };
}

const fmt = (findings) => findings.map((f) => `${f.severity}:${f.title}`).join(" | ") || "(none)";

// 版本文案按实测钉住（docs/research/opencode-1x-vs-2x.md §2）：1.x 是裸 `1.19.6`，
// 2.x 是带前缀的 `opencode v2.4.4` ⇒ 2.x 的匹配不能要求行首。
const cases = [
  { label: "1.x", bin: binV1, expect: "v1", versionIn: /^1\.\d+\.\d+$/m, helpOnStderr: true },
  { label: "2.x", bin: binV2, expect: "v2", versionIn: /2\.\d+\.\d+\s*$/m, helpOnStderr: false },
];

for (const c of cases) {
  console.log(`\n=== ${c.label}: ${c.bin}`);

  // 1. 版本身份
  const version = versionOutput(c.bin);
  check(
    c.versionIn.test(version),
    `${c.label} bin reports its own major version`,
    `--version gave ${JSON.stringify(version)}`,
  );

  // 2. doctor / compat=auto —— 本脚本唯一一次真 spawn（见文件头的顺序说明）
  const autoHome = writeHome(`${c.expect}-auto`, configFor(c.bin, "auto"));
  const report = await doctor({ home: autoHome, userHome: autoHome });
  const errors = report.findings.filter((f) => f.severity === "error");
  check(
    errors.length === 0 && report.ok,
    "doctor: no error findings with compat=auto",
    fmt(errors),
  );
  const probeOk = report.findings.filter(
    (f) => f.severity === "ok" && /opencode compat probe works/.test(f.title),
  );
  check(
    probeOk.length === 1,
    "doctor: the compat probe itself is the finding that ran (not the failure branch)",
    fmt(report.findings),
  );
  check(
    probeOk.length === 1 && probeOk[0].detail.includes(c.bin),
    "doctor: that probe ran against the bin under test",
    probeOk[0]?.detail,
  );

  // 3. 判定（命中 doctor 刚产生的缓存 = 同一次真实探测）
  const probe = await probeCompat({ bin: c.bin });
  check(
    probe.verdict === c.expect,
    `probeCompat judges ${c.label} as ${c.expect}`,
    `got ${probe.verdict ?? `null (reason=${probe.reason})`}; stderr tail: ${JSON.stringify(probe.stderr.trim().slice(-200))}`,
  );
  if (c.helpOnStderr) {
    // 1.x 的 help 全在 stderr（实测 1.19.6：stdout 0 字节）⇒ 这条钉住「探测必须合并两路」：
    // 只读 stdout 的实现会把 1.x 判成 empty，而不是判成 v1。
    // ⚠️ 不能要求看到 "opencode run"（help 的标题行）：probeCompat 只回传 stderr 的**末 2KB**，
    // 标题早被截掉了。yargs 的类型标记（`[boolean]` 等）在末尾仍在，用它判「这段确实是 help」。
    check(
      /\[(boolean|string|array|number)\]/.test(probe.stderr),
      "1.x prints `run --help` to stderr (the probe merges both streams)",
      JSON.stringify(probe.stderr.slice(-200)),
    );
  }

  // 4. 决策 → argv
  const argv = buildResolvedArgv({
    bin: c.bin,
    compat: "auto",
    probed: probe.verdict,
    extraFlags: ["--auto"],
  });
  check(argv[0] === c.bin && argv[1] === "run", "argv starts with `<bin> run`", JSON.stringify(argv));
  check(
    argv.includes("--format") && argv[argv.indexOf("--format") + 1] === "json",
    "argv keeps `--format json`",
    JSON.stringify(argv),
  );
  check(argv.includes("--auto"), "argv forwards the configured extra_flags", JSON.stringify(argv));
  const wantStandalone = c.expect === "v2";
  check(
    argv.includes("--standalone") === wantStandalone,
    `argv ${wantStandalone ? "carries" : "omits"} --standalone for ${c.label}`,
    JSON.stringify(argv),
  );

  // 用户手写同名 flag：1.x 上一律剔除（留着必然 exit 1），2.x 上最多留一个
  const stripped = buildResolvedArgv({
    bin: c.bin,
    compat: "auto",
    probed: probe.verdict,
    extraFlags: ["--auto", "--standalone=1"],
  });
  const standaloneCount = stripped.filter((f) => f === "--standalone" || f.startsWith("--standalone=")).length;
  check(
    standaloneCount === (wantStandalone ? 1 : 0),
    `exactly ${wantStandalone ? "one" : "zero"} --standalone flag after de-duplication`,
    JSON.stringify(stripped),
  );

  // 5. pin 住 compat ⇒ 不探测（逃生舱语义：显式值原样采用）
  const opposite = c.expect === "v2" ? "v1" : "v2";
  const pinnedHome = writeHome(`${c.expect}-pinned`, configFor(c.bin, opposite));
  const pinned = await doctor({ home: pinnedHome, userHome: pinnedHome });
  check(
    pinned.findings.some((f) => f.severity === "info" && f.title.includes(`pinned to ${opposite}`)),
    `doctor: compat pinned to ${opposite} is reported as info`,
    fmt(pinned.findings),
  );
  check(
    !pinned.findings.some((f) => /opencode compat probe works/.test(f.title)),
    "doctor: a pinned compat value skips the probe entirely",
    fmt(pinned.findings),
  );
  check(pinned.ok, "doctor: the pinned run has no error findings", fmt(pinned.findings.filter((f) => f.severity === "error")));
}

// 负控：装坏/装错时 doctor 必须说出来（而不是等第一个任务超时）
console.log("\n=== negative control: a bin that cannot answer `run --help`");
{
  const dir = mkdtempSync(join(tmpdir(), "agent-ex-contract-dead-"));
  const stub = join(dir, "dead-opencode");
  writeFileSync(stub, "#!/bin/sh\nexit 1\n");
  chmodSync(stub, 0o755);
  const home = writeHome("dead", configFor(stub, "auto"));
  const report = await doctor({ home, userHome: home });
  check(
    report.findings.some((f) => f.severity === "error" && f.title.includes("does not answer `run --help`")),
    "doctor: a dead bin is reported as an error",
    fmt(report.findings),
  );
  check(report.ok === false, "doctor: a dead bin makes the verdict not-ok", fmt(report.findings));
}

if (failures.length > 0) {
  console.error(`\n${failures.length} assertion(s) failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`\nall assertions passed (${binV1} / ${binV2})`);
