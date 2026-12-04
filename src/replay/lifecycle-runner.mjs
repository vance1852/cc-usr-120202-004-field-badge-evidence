import path from "node:path";
import { fileURLToPath } from "node:url";
import { runBatch, loadBatchFile, formatBatchLog } from "./batch-runner.mjs";
import { BUCKET } from "../core/model.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const LIFECYCLE_BATCH_PATH = path.resolve(HERE, "../../fixtures/lifecycle-batch.json");

function makeChecks() {
  const checks = [];
  return {
    checks,
    ok(name, cond, detail = "") {
      checks.push({ name, ok: Boolean(cond), detail: typeof detail === "string" ? detail : JSON.stringify(detail) });
    },
  };
}

function findEvidence(sys, messageId) {
  return [...sys.evidence.values()].find((e) => e.messageId === messageId) ?? null;
}

/** 运行另一批数据并执行全生命周期验收断言。 */
export function runLifecycle(batchFile = LIFECYCLE_BATCH_PATH) {
  const batch = loadBatchFile(batchFile);
  const ctx = runBatch(batch);
  const { sys, T } = ctx;
  // 在复核变更之前固化批次日志与最终四桶看板摘要
  const batchLog = formatBatchLog(ctx);
  const { checks, ok } = makeChecks();
  const endAt = T(55);
  const board = sys.board(endAt);
  const views = {};
  for (const o of batch.orders) views[o.orderId] = sys.buildOrderView(o.orderId, endAt);

  // 1. 两个被预期拒绝的派发（资质失效 / 旧牌失联）
  const negDispatches = ctx.log.filter((l) => l.do === "dispatch-expect-error").map((l) => l.output);
  ok("资质临时失效期间派发被拒绝（qualification_inactive）", negDispatches.some((l) => l.expectedCode === "qualification_inactive" && l.ok && l.code === "qualification_inactive"), JSON.stringify(negDispatches));
  ok("旧工牌失联后向它派新任务被拒绝（badge_unavailable）", negDispatches.some((l) => l.expectedCode === "badge_unavailable" && l.ok && l.code === "badge_unavailable"), JSON.stringify(negDispatches));

  // 2. WO-5001 全链路：离线开始/关键操作 → 资质变化 → 改派 → 撤回 → 旧授权迟到事件待核 → 新人重做收尾 → 见证结单
  const eStart = findEvidence(sys, "m-zhao-start");
  const eKey = findEvidence(sys, "m-zhao-key");
  const eStale = findEvidence(sys, "m-zhao-stale-close");
  const eLeave = findEvidence(sys, "m-zhao-leave-16");
  const eTrap = findEvidence(sys, "m-trap-cross-order");
  const eQClose = findEvidence(sys, "m-qian-5001-close");
  ok("WO-5001 赵建离线开始与关键操作证据裁决有效", eStart?.status === "verified" && eKey?.status === "verified", JSON.stringify({ s: eStart?.status, k: eKey?.status }));
  const keyCopies = [...sys.evidence.values()].filter((e) => e.messageId === "m-zhao-key").length;
  ok("重复投递的关键操作消息只保留一份事实", keyCopies === 1 && ctx.log.some((l) => l.output?.status === "duplicate" && l.output?.messageId === "m-zhao-key"), `copies=${keyCopies}`);
  ok("WO-5001 旧授权在资质失效+改派+撤回后仍记录的收尾进入待核（保留事实、不计完成）", eStale?.status === "pending" && eStale?.pendingReason === "late_authority_change" && eStale.reasons.includes("consent_withdrawn_before_event"), JSON.stringify({ status: eStale?.status, reason: eStale?.pendingReason, reasons: eStale?.reasons }));
  ok("旧工牌失联不影响其已产生的合法离开证据经替换工牌补传归档", eLeave?.status === "verified" && eLeave.workerId === "W-ZHAO" && eLeave.relayBadgeId === "B-ZHAO-NEW" && eLeave.observedAt === T(16), JSON.stringify({ status: eLeave?.status, relay: eLeave?.relayBadgeId }));
  ok("跨工单复用 WO-5001 授权操作 WO-5002 被硬拒绝（授权不跨户/跨单扩展）", eTrap?.status === "rejected" && eTrap.reasons.includes("scope_order_mismatch"), JSON.stringify(eTrap?.reasons));
  ok("WO-5001 改派后钱锐在新授权+住户重新确认下完成安全收尾", eQClose?.status === "verified" && eQClose.workerId === "W-QIAN", JSON.stringify(eQClose?.status));

  const v5001 = views["WO-5001"];
  ok("WO-5001 已结单且分桶为已经交付", v5001.closedAt !== null && v5001.bucket === BUCKET.DELIVERED, `bucket=${v5001.bucket}`);
  const closure5001 = sys.orders.get("WO-5001").closure;
  const closureWorkers = [...new Set(closure5001.segments.map((s) => s.workerId))].sort();
  ok("WO-5001 结单摘要同时保留赵建旧阶段（开始/关键操作）与钱锐收尾分段", JSON.stringify(closureWorkers) === JSON.stringify(["W-QIAN", "W-ZHAO"]) && closure5001.segments.some((s) => s.workerId === "W-ZHAO" && s.stepCode === "key_operation") && closure5001.segments.some((s) => s.workerId === "W-QIAN" && s.stepCode === "safe_close"), JSON.stringify(closure5001.segments.map((s) => [s.workerId, s.stepCode])));
  ok("WO-5001 结单含林岚的交付见证", closure5001.witnesses.length === 1 && closure5001.witnesses[0].residentId === "R-LIN" && closure5001.witnesses[0].result === "confirmed");
  ok("WO-5002 上没有赵建的任何分段（跨单陷阱未污染新工单）", views["WO-5002"].segments.every((s) => s.workerId === "W-QIAN") && views["WO-5002"].closedAt !== null);

  // 3. 资质时间线
  ok("资质按工种/区域/有效期/状态时间线生效：20 分赵建维修资质暂停、30 分恢复", sys.qualificationHoldsAt("W-ZHAO", "gas_repair", "RJ-03", T(20)) === null && !!sys.qualificationHoldsAt("W-ZHAO", "gas_repair", "RJ-03", T(30)));

  // 4. 旧牌失联限制 + 替换牌承接新任务
  const oldBadge = sys.badges.get("B-ZHAO-OLD");
  const newBadge = sys.badges.get("B-ZHAO-NEW");
  ok("旧工牌密钥状态为 lost 且绑定代际 1；替换工牌代际 2 活跃", oldBadge.keyStatus === "lost" && oldBadge.epoch === 1 && newBadge.keyStatus === "active" && newBadge.epoch === 2);
  const zhaoCtxEnd = sys.workerContext("W-ZHAO", endAt);
  const w5003 = zhaoCtxEnd.access.find((a) => a.orderId === "WO-5003");
  ok("赵建凭替换工牌对 WO-5003 判定可进入（资质恢复+新代际密钥）", w5003?.canEnter === true && w5003.grantChecks.every((g) => g.badgeId === "B-ZHAO-NEW" && g.authorized), JSON.stringify(w5003?.grantChecks));
  const oldBadgeGrants = [...sys.grants.values()].filter((g) => g.badgeId === "B-ZHAO-OLD");
  ok("旧工牌名下授权均已终止/被取代，不能再承接新任务", oldBadgeGrants.every((g) => sys.grantStateAt(g, endAt) !== "active"), oldBadgeGrants.map((g) => `${g.grantId}:${sys.grantStateAt(g, endAt)}`).join(","));

  // 5. 最终四桶齐备且互不混淆
  const bucketOf = Object.fromEntries(board.orders.map((o) => [o.orderId, o.bucket]));
  ok("最终看板清楚区分四桶：5003 可进入 / 5004 可继续收尾 / 5005 待核证据 / 5001·5002 已经交付",
    bucketOf["WO-5003"] === BUCKET.ENTRY_ALLOWED &&
    bucketOf["WO-5004"] === BUCKET.WRAPUP_CONTINUABLE &&
    bucketOf["WO-5005"] === BUCKET.EVIDENCE_PENDING &&
    bucketOf["WO-5001"] === BUCKET.DELIVERED &&
    bucketOf["WO-5002"] === BUCKET.DELIVERED,
    JSON.stringify(bucketOf));
  const e5005Stale = findEvidence(sys, "m-zhao-5005-stale-close");
  ok("WO-5005 撤回未达新牌时的收尾动作待核，且不覆盖已验证的开始", e5005Stale?.status === "pending" && views["WO-5005"].segments.some((s) => s.messageId === "m-zhao-5005-start") && views["WO-5005"].missingSteps.includes("safe_close"), JSON.stringify({ stale: e5005Stale?.status, missing: views["WO-5005"].missingSteps }));
  ok("待核队列包含两条迟到/撤回上下文证据", board.reviewQueue.length >= 2 && board.reviewQueue.some((e) => e.messageId === "m-zhao-stale-close") && board.reviewQueue.some((e) => e.messageId === "m-zhao-5005-stale-close"), `queue=${board.reviewQueue.map((e) => e.messageId).join(",")}`);

  // 6. 结单不可伪造
  let closeError = null;
  try {
    sys.closeOrder("WO-5003", { actorId: "dispatcher-01", at: endAt });
  } catch (err) {
    closeError = err;
  }
  ok("未开始/无见证的 WO-5003 不能被后台直接结单", closeError?.code === "closure_requirements_missing", closeError?.message ?? "未拒绝");

  // 7. 住户核验入口数据完整（林岚可见两名办理人与完整时间线；待核项透明展示）
  const verifyLin = sys.residentVerify("R-LIN", "WO-5001", endAt);
  const verifyWorkers = verifyLin.workers.map((w) => w.workerId).sort();
  ok("住户核验视图列出 WO-5001 全部实际办理人（赵建+钱锐）与资质/工牌状态", JSON.stringify(verifyWorkers) === JSON.stringify(["W-QIAN", "W-ZHAO"]) && verifyLin.checks.some((c) => c.name.includes("交付见证") && c.ok), JSON.stringify(verifyWorkers));
  ok("住户核验视图透明暴露未核证据（verifiable=false 但 dossier 完整）", verifyLin.verifiable === false && verifyLin.order.pendingEvidence.some((e) => e.messageId === "m-zhao-stale-close"));

  // 8. 复核流程：调度可驳回 WO-5005 探针式待核，状态流转正确
  const reviewed = sys.reviewEvidence(e5005Stale.evidenceId, { decision: "reject", reviewerId: "dispatcher-01", note: "住户已撤回且变更已生效，该离线收尾不予采信", at: T(54) });
  ok("调度复核驳回后证据状态为 review_rejected 并退出待核队列", reviewed.status === "review_rejected" && !sys.board(T(55)).reviewQueue.some((e) => e.evidenceId === reviewed.evidenceId));

  return { batch, ctx, sys, T, checks, allPassed: checks.every((c) => c.ok), board, views, formatLog: batchLog };
}

export function formatLifecycleReport(result) {
  const lines = [];
  lines.push("\n===== 第二批数据全生命周期回放（lifecycle-batch-02）=====");
  lines.push(result.formatLog);
  lines.push("");
  lines.push("生命周期验收检查：");
  for (const c of result.checks) lines.push(`  ${c.ok ? "✅" : "❌"} ${c.name}${c.ok ? "" : `  ← ${c.detail}`}`);
  lines.push(`\n结果：${result.checks.filter((c) => c.ok).length}/${result.checks.length} 项通过；allPassed=${result.allPassed}`);
  return lines.join("\n");
}
