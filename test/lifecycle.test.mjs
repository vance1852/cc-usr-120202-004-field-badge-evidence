import test from "node:test";
import assert from "node:assert/strict";
import { runLifecycle, LIFECYCLE_BATCH_PATH } from "../src/replay/lifecycle-runner.mjs";
import { runBatch, loadBatchFile } from "../src/replay/batch-runner.mjs";
import { BUCKET } from "../src/core/model.mjs";

test("第二批次全生命周期验收 23 项检查全部通过", () => {
  const result = runLifecycle();
  const failed = result.checks.filter((c) => !c.ok);
  assert.deepEqual(failed, [], `失败：${failed.map((f) => `${f.name}（${f.detail}）`).join("；")}`);
  assert.equal(result.allPassed, true);
});

test("另一批数据的最终看板同时包含四个主分桶且归属正确", () => {
  const { board } = runLifecycle();
  const byOrder = Object.fromEntries(board.orders.map((o) => [o.orderId, o.bucket]));
  assert.equal(byOrder["WO-5001"], BUCKET.DELIVERED);
  assert.equal(byOrder["WO-5002"], BUCKET.DELIVERED);
  assert.equal(byOrder["WO-5003"], BUCKET.ENTRY_ALLOWED);
  assert.equal(byOrder["WO-5004"], BUCKET.WRAPUP_CONTINUABLE);
  assert.equal(byOrder["WO-5005"], BUCKET.EVIDENCE_PENDING);
  assert.ok(board.buckets.delivered >= 2);
  assert.ok(board.reviewQueue.some((e) => e.messageId === "m-zhao-stale-close"));
});

test("通用批次解释器可直接执行 fixtures/lifecycle-batch.json", () => {
  const batch = loadBatchFile(LIFECYCLE_BATCH_PATH);
  const ctx = runBatch(batch);
  assert.equal(ctx.batch.batchId, "lifecycle-batch-02");
  assert.ok(ctx.log.length >= 40);
  const board = ctx.sys.board(ctx.clock.at(55));
  const byOrder = Object.fromEntries(board.orders.map((o) => [o.orderId, o.bucket]));
  assert.deepEqual(byOrder, batch.expectedFinalBoard);
});

test("旧工牌失联后：新派发被拒，旧证据仍可经替换工牌归档", () => {
  const { sys } = runLifecycle();
  const oldLeave = [...sys.evidence.values()].find((e) => e.messageId === "m-zhao-leave-16");
  assert.equal(oldLeave.status, "verified");
  assert.equal(oldLeave.relayBadgeId, "B-ZHAO-NEW");
  assert.equal(sys.badges.get("B-ZHAO-OLD").keyStatus, "lost");
  assert.throws(
    () =>
      sys.issueGrant({
        orderId: "WO-5003",
        workerId: "W-ZHAO",
        badgeId: "B-ZHAO-OLD",
        steps: ["start"],
        at: sys.clock.at(40),
      }),
    /badge_unavailable|工牌密钥状态不可用/,
  );
  // 替换工牌（代际 2）在资质恢复后可承接
  const g = sys.issueGrant({
    orderId: "WO-5003",
    workerId: "W-ZHAO",
    badgeId: "B-ZHAO-NEW",
    steps: ["start"],
    at: sys.clock.at(40),
  });
  assert.equal(g.bindingGeneration, 2);
});
