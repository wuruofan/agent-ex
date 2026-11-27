import { readFileSync } from "node:fs";

/**
 * 当前包的版本号 —— 所有「让用户照抄一条 `npx agent-ex-mcp@X …`」的地方都用它。
 *
 * 为什么必须钉版本、而不是 `@latest`：这些命令是**由当前这个进程**打印的，用户在
 * 它的指引下跑；npx 拉 latest 可能装到一个比它新的版本，那份代码写出的 config
 * 这份 server 未必认识。钉住自己 = 「我说的和我会读的是同一个东西」。
 *
 * 为什么单独成文件：`submit.ts`（MCP 工具）与 `init.ts`（CLI 向导）都要用。让 init
 * 去 import `tools/submit.ts` 会把 store / spawn-runner 一并拖进 CLI 路径，而
 * `AGENTS.md` 硬约束 7 要求 server 的依赖链上每一环都便宜。
 *
 * 路径推导：`src/pkg-version.ts` 与 `dist/pkg-version.js` 都在包根下一层，故 `../package.json`
 * 两种运行形态（tsx 直跑 / 编译产物）都成立。
 */
export function packageVersion(): string {
  try {
    const pkg = JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    ) as { version?: unknown };
    return typeof pkg.version === "string" ? pkg.version : "0.0.0";
  } catch {
    // 读不到就退化成 0.0.0：命令里出现 `agent-ex-mcp@0.0.0` 会被 npm 明确拒绝，
    // 比静默变成 `@latest`（拉到一个我们不认识的版本）更安全。
    return "0.0.0";
  }
}
