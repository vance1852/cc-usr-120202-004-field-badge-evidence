#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startServer } from "./server/index.mjs";
import { runHandoverAll, runHandoverBranch, formatHandoverReport } from "./replay/handover-runner.mjs";
import { runLifecycle, formatLifecycleReport } from "./replay/lifecycle-runner.mjs";
import { runBatch, loadBatchFile, formatBatchLog } from "./replay/batch-runner.mjs";
import { checkScenario, loadScenario } from "./scenario-validator.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");

function parseFlags(argv) {
  const flags = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      flags._.push(a);
    }
  }
  return flags;
}

function stripNonSerializable(value) {
  return JSON.parse(
    JSON.stringify(value, (key, val) => {
      if (key === "sys" || key === "serverKeyPair" || key === "keyPair" || key === "clock") return undefined;
      if (typeof val === "bigint") return Number(val);
      return val;
    }),
  );
}

function printHelp() {
  console.log(`
cc-field-badge-evidence — 燃气智能工牌授权与服务见证服务

用法：
  node src/cli.mjs serve [--port 4173] [--host 127.0.0.1] [--demo handover-a|handover-b|lifecycle]
      启动 HTTP 服务与网页控制台（调度/住户/维修员三入口）

  node src/cli.mjs replay handover [--branch A|B|all] [--json] [--report <path>]
      读取 handover-scenario.json，分开验收“保留原维修员”与“移交新人”两支

  node src/cli.mjs replay lifecycle [--json] [--report <path>]
      用另一批人员/工牌/工单/事件走完整生命周期并验收四桶

  node src/cli.mjs replay batch <fixture.json> [--json]
      执行任意声明式批次（同 fixtures/lifecycle-batch.json 格式）

  node src/cli.mjs check [fixtures/scenario.json]
      校验既有设备消息契约资料结构

npm 脚本：
  npm start                 启动服务
  npm run serve:demo -- handover-a   带交接A演示数据启动控制台
  npm run replay:handover   两支交接回放验收
  npm run replay:lifecycle 第二批全生命周期验收
  npm test                  运行全部自动化测试
`);
}

async function main() {
  const flags = parseFlags(process.argv.slice(2));
  const [command, subcommand, ...rest] = flags._;

  if (!command || flags.help || flags.h) return printHelp();

  if (command === "serve") {
    await startServer({ port: flags.port ?? 4173, host: flags.host ?? "127.0.0.1", demo: flags.demo ?? null });
    return;
  }

  if (command === "check") {
    const file = rest[0] ?? path.join(ROOT, "fixtures", "scenario.json");
    const errors = checkScenario(loadScenario(file));
    if (errors.length) {
      for (const e of errors) console.error(e);
      process.exit(1);
    }
    console.log(`合成资料结构有效：${file}`);
    return;
  }

  if (command === "replay" && subcommand === "handover") {
    const branch = (flags.branch ?? "all").toUpperCase();
    const results = branch === "ALL" ? runHandoverAll() : { [branch]: runHandoverBranch(branch) };
    if (flags.json) {
      console.log(JSON.stringify(stripNonSerializable(results), null, 2));
    } else {
      for (const key of Object.keys(results).sort()) console.log(formatHandoverReport(results[key]));
    }
    if (flags.report) {
      fs.mkdirSync(path.dirname(path.resolve(flags.report)), { recursive: true });
      fs.writeFileSync(path.resolve(flags.report), JSON.stringify(stripNonSerializable(results), null, 2));
      console.log(`\n报告已写入：${flags.report}`);
    }
    const allPassed = Object.values(results).every((r) => r.allPassed);
    process.exitCode = allPassed ? 0 : 1;
    return;
  }

  if (command === "replay" && subcommand === "lifecycle") {
    const result = runLifecycle();
    if (flags.json) console.log(JSON.stringify(stripNonSerializable(result), null, 2));
    else console.log(formatLifecycleReport(result));
    if (flags.report) {
      fs.mkdirSync(path.dirname(path.resolve(flags.report)), { recursive: true });
      fs.writeFileSync(path.resolve(flags.report), JSON.stringify(stripNonSerializable(result), null, 2));
      console.log(`\n报告已写入：${flags.report}`);
    }
    process.exitCode = result.allPassed ? 0 : 1;
    return;
  }

  if (command === "replay" && subcommand === "batch") {
    const file = rest[0];
    if (!file) {
      console.error("用法：node src/cli.mjs replay batch <fixture.json>");
      process.exit(2);
    }
    const ctx = runBatch(loadBatchFile(path.resolve(file)));
    if (flags.json) {
      console.log(JSON.stringify(stripNonSerializable({ batch: ctx.batch.batchId, log: ctx.log, board: ctx.sys.board(ctx.clock.now()) }), null, 2));
    } else {
      console.log(formatBatchLog(ctx));
    }
    return;
  }

  printHelp();
  process.exit(2);
}

main().catch((err) => {
  console.error("执行失败：", err.stack ?? err.message);
  process.exit(1);
});
