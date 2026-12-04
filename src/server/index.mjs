import { createServer, listen } from "./server.mjs";
import { DomainSystem } from "../core/system.mjs";
import { Clock } from "../core/clock.mjs";
import { runHandoverBranch } from "../replay/handover-runner.mjs";
import { runBatch, loadBatchFile } from "../replay/batch-runner.mjs";
import { LIFECYCLE_BATCH_PATH } from "../replay/lifecycle-runner.mjs";

/**
 * 启动 HTTP 服务。--demo 可在启动时把一份合成回放结果装入服务内存，
 * 便于直接用网页控制台核对（默认空系统，可通过 API 录入真实/其他批次数据）。
 */
export async function startServer(options = {}) {
  const port = Number(options.port ?? process.env.PORT ?? 4173);
  const host = options.host ?? process.env.HOST ?? "127.0.0.1";
  let system = new DomainSystem({ clock: new Clock() });
  const demo = options.demo ?? null;

  if (demo === "handover-a" || demo === "handover-b") {
    const branchKey = demo === "handover-a" ? "A" : "B";
    const result = runHandoverBranch(branchKey);
    system = result.sys;
    system.demo = {
      kind: demo,
      branch: branchKey,
      allPassed: result.allPassed,
      checksPassed: result.checks.filter((c) => c.ok).length,
      checksTotal: result.checks.length,
      defaults: { residentId: "resident-O", orderId: "O", workerId: branchKey === "A" ? "S1" : "S2" },
    };
  } else if (demo === "lifecycle") {
    const ctx = runBatch(loadBatchFile(LIFECYCLE_BATCH_PATH));
    system = ctx.sys;
    system.demo = { kind: "lifecycle", batchId: ctx.batch.batchId, defaults: { residentId: "R-LIN", orderId: "WO-5001", workerId: "W-QIAN" } };
  } else if (demo) {
    throw new Error(`未知 demo：${demo}（可选 handover-a / handover-b / lifecycle）`);
  }

  const server = createServer(system);
  const info = await listen(server, port, host);
  return { server, system, ...info, demo };
}

// 直接运行：node src/server/index.mjs [--port 4173] [--demo handover-a]
if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const getArg = (name, fallback) => {
    const i = args.indexOf(`--${name}`);
    return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
  };
  const { url, port } = await startServer({ port: getArg("port"), host: getArg("host", "127.0.0.1"), demo: getArg("demo", null) });
  console.log(`cc-field-badge-evidence 服务已启动：${url}`);
  console.log(`控制台：${url}/ ｜ 看板 API：${url}/api/board ｜ 健康检查：${url}/api/health`);
  if (getArg("demo", null)) console.log(`已装载演示数据：${getArg("demo", null)}`);
}
