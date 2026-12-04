/**
 * 增量 tail 一个文本文件（轮询实现），只把**新追加**的行交给回调。
 *
 * 为什么不用 `fs.watch`：厂商日志会轮转/被替换，macOS 上的 watch 在文件被 rename 之后
 * 会静默失效（不报错、也不再触发）——那正是「看不出来它已经不看文件了」的故障形态。
 * 轮询一次 `stat` 的代价可以忽略（1s 一次），但状态永远是真的。
 *
 * 为什么会话从**文件末尾**开始：调用方是「任务已经跑起来、要盯住它之后写的错误」。
 * 从文件头读会把上一个任务或上一轮 attempt 的错误重放一遍，把刚续跑的任务误判成
 * 「又撞额度了」——历史行不是证据，只有 spawn 之后新写的才是。
 * 反过来，文件在 watch 开始后才出现（首次创建 / 轮转新建）时从 0 读：它里面不可能有历史行。
 *
 * 失败一律静默：文件不存在（用户没装这个 CLI / 换了日志目录）、读不动（权限）都只是
 * 「这个观测面不可用」，绝不能让任务因此失败。可观测性只能是加法。
 */
import { closeSync, openSync, readSync, statSync } from "node:fs";

export interface TailOptions {
  /** 轮询间隔，默认 1000ms。 */
  intervalMs?: number;
}

/** 开始 tail；返回 stop()。文件此时不存在也没关系——出现后会自动跟上。 */
export function tailFile(path: string, onLine: (line: string) => void, opts: TailOptions = {}): () => void {
  // 已存在的文件：定位到**末尾**（历史行不重放，见文件头）。
  // 还不存在的文件：从 0 开始（它出现时里面的每一行都是 watch 启动之后写的，包括轮转新建的文件）。
  let offset = -1;
  try {
    offset = statSync(path).size;
  } catch {
    offset = -1;
  }
  let pending = ""; // 上次读到的半行：写者可能把一行拆成两次 write
  let stopped = false;
  const timer = setInterval(poll, opts.intervalMs ?? 1000);
  timer.unref();

  function poll(): void {
    if (stopped) return;
    let size: number;
    try {
      size = statSync(path).size;
    } catch {
      return; // 还没有文件：下次继续等
    }
    if (offset < 0) offset = 0; // 文件是 watch 开始后才出现的 ⇒ 从头读
    if (size < offset) { // 被截断 / 轮转（新文件从 0 开始）
      offset = 0;
      pending = "";
    }
    if (size === offset) return;

    let chunk: Buffer;
    try {
      const fd = openSync(path, "r");
      try {
        const buf = Buffer.allocUnsafe(size - offset);
        const n = readSync(fd, buf, 0, buf.length, offset);
        chunk = buf.subarray(0, n);
      } finally {
        closeSync(fd);
      }
    } catch {
      return; // 读失败（权限 / 文件刚被替换）⇒ 下一轮再试
    }
    offset += chunk.length;

    const lines = (pending + chunk.toString("utf8")).split("\n");
    pending = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;
      // 回调抛异常会穿出去打断这个 interval ⇒ 变成 uncaughtException ⇒ runner 当场死、
      // 任务卡在 running。观测面出错只该丢一条日志，不该带走任务。
      try {
        onLine(line);
      } catch (e) {
        console.error("[log-tail] consumer threw:", e);
      }
    }
  }

  // 同步走一次：把「构造完到第一次 interval 之间」这段窗口也覆盖掉。
  poll();

  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
