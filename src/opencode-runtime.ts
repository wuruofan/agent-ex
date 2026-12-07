/**
 * 自举的 opencode 运行时：版本常量、安装位置、读版本戳。
 *
 * 为什么不并进 `bootstrap.ts`：doctor 也要判断「runtime 是否与本版 agent-ex 对应」，而
 * bootstrap.ts 持有 `child_process`。把「常量 / 路径 / 读一个文件」放在这里，任何只读场景
 * 都不会被拖进 `child_process`（硬约束 7 的同一条精神：进 server 的模块必须便宜）。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { agentExHome } from "./paths.js";

/**
 * 本版 agent-ex 校准过的 opencode 版本 —— 自举装的就是它，不是 `@latest`。
 *
 * 理由：自举是我们唯一能控制的安装路径，就该保证装出来的组合**一定**校准过
 * （`src/executors/opencode.ts` 的 `parseEvent` 是按真实样本校准的，遇到不认识的事件只返回
 * `null` —— 降级不报错，所以版本漂移的表现是「任务报告静默缺工具明细」）。
 * 用 `@latest` 等于把这条路径变成唯一会漂移的地方。
 *
 * **bump 规则**（改这个常量前必须做完）：
 *   1. 跑 `opencode run --format json --auto -m <free-model> "…"`，确认事件顶层/内层字段
 *      仍与 `tests/fixtures/opencode-events.jsonl` 同构；
 *   2. 把新样本存成 `tests/fixtures/opencode-events-<version>.jsonl`；
 *   3. 把新版本加进 `OPENCODE_CALIBRATED`，再改这里（顺序反了会让测试先红）。
 */
export const OPENCODE_VERSION = "1.19.6";

/**
 * 已实测过事件格式**同构**的版本；doctor 用它判断「用户自己装的版本会不会解析不全」。
 *
 * 自举路径恒等于 OPENCODE_VERSION，不需要提示；真正可能不校准的是用户自己装的那个。
 * 必须包含 OPENCODE_VERSION（`tests/bootstrap.test.ts` 钉住），否则会出现「装的 A、判据的 B」。
 *
 * ⚠️ **当前没有任何 src 代码消费这个常量**（只有 `tests/bootstrap.test.ts` 断言它含 VERSION）。
 * 也就是说「doctor 会提示未校准版本」这件事**尚未实现** —— 上面那句描述的是设计意图，不是现状。
 * 要给 doctor 接线时记得同步这条注释；在那之前别把它当成已有行为。
 *
 * 2.4.4 已按 bump 三步校准过（fixture：`tests/fixtures/opencode-events-2.4.4.jsonl`，
 * 包含 `input.path` 与 `error.{type,message}` 的真实形态），所以它在册。
 */
export const OPENCODE_CALIBRATED: readonly string[] = ["1.18.33", "1.19.6", "2.4.4"];

/** 自举的安装根目录。与 AGENT_EX_HOME 同生命周期，不写全局环境。 */
export function opencodeRuntimeDir(home: string = agentExHome()): string {
  return join(home, "runtime", "opencode");
}

/**
 * 装出来的可执行文件。
 *
 * `npm install --prefix` 会在 `<prefix>/node_modules/.bin/` 建入口；POSIX 上是软链到
 * `../opencode-ai/bin/opencode.exe`（原生二进制，不是 node shim），`existsSync` 会跟随软链，
 * 所以能过 `validate()` 的 bin 存在性检查。Windows 上是 `.cmd` 包装。
 */
export function opencodeBinPath(home: string = agentExHome()): string {
  const name = process.platform === "win32" ? "opencode.cmd" : "opencode";
  return join(opencodeRuntimeDir(home), "node_modules", ".bin", name);
}

/** 版本戳：装成功后写 `<bin> --version` 的**实际输出**（不是常量字面量）。 */
export function opencodeVersionFile(home: string = agentExHome()): string {
  return join(opencodeRuntimeDir(home), ".version");
}

/**
 * 读版本戳；缺失或空文件返回 null。
 *
 * 刻意只读文件、不 spawn（doctor 依赖这一点）：`collectConfigIssues` 被所有写盘路径消费，
 * 里面不能有子进程。
 */
export function readOpencodeRuntimeVersion(home: string = agentExHome()): string | null {
  try {
    const v = readFileSync(opencodeVersionFile(home), "utf8").trim();
    return v.length > 0 ? v : null;
  } catch {
    return null;
  }
}
