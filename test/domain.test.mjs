import test from "node:test";
import assert from "node:assert/strict";
import { DomainSystem } from "../src/core/system.mjs";
import { Clock } from "../src/core/clock.mjs";
import { BadgeSim } from "../src/replay/badge-sim.mjs";
import { ATTESTATION, BUCKET } from "../src/core/model.mjs";

function buildWorld({ base = Date.parse("2026-12-04T09:00:00+08:00") } = {}) {
  const clock = new Clock(base);
  const sys = new DomainSystem({ clock });
  const T = (m, s = 0) => clock.at(m, s);
  sys.registerPerson({ id: "W1", kind: "worker", label: "维修员" });
  sys.registerPerson({ id: "R1", kind: "resident_witness", label: "住户" });
  sys.registerHousehold({ id: "H1", residentId: "R1", regionCode: "R-A", address: "某小区 1-101" });
  sys.addQualification({ id: "Q1", workerId: "W1", tradeCode: "repair", regionCode: "R-A", validFrom: T(-100), validTo: T(100), at: T(-1) });
  const badge = new BadgeSim(sys, { badgeId: "B1", workerId: "W1", epoch: 1, keyId: "K1", clock });
  sys.createOrder({
    orderId: "O1",
    householdId: "H1",
    residentId: "R1",
    regionCode: "R-A",
    requiredSteps: [
      { code: "start", label: "开始" },
      { code: "safe_close", label: "收尾", qualTrade: "repair" },
    ],
    appointment: { start: T(10), end: T(20), status: "confirmed" },
    at: T(0),
  });
  const grant = sys.issueGrant({ orderId: "O1", workerId: "W1", badgeId: "B1", steps: ["start", "safe_close"], at: T(5) });
  badge.sync(T(5));
  return { sys, clock, T, badge, grant };
}

test("未签署的改约邀约不改变原时段承诺；签署后才切换", () => {
  const { sys, T } = buildWorld();
  const offer = sys.offerReschedule({ orderId: "O1", windows: [[T(40), T(50)]], at: T(25) });
  let view = sys.buildOrderView("O1", T(30));
  assert.equal(view.appointment.start, T(10));
  assert.equal(view.appointment.status, "confirmed");

  sys.recordAttestation({
    at: T(35), residentId: "R1", orderId: "O1", type: ATTESTATION.RESCHEDULE_SIGN,
    payload: { offerId: offer.offerId },
  });
  sys.signReschedule({ offerId: offer.offerId, residentId: "R1", window: [T(40), T(50)], at: T(35) });
  view = sys.buildOrderView("O1", T(36));
  assert.equal(view.appointment.start, T(40));
  assert.equal(view.appointment.status, "moved_confirmed");
  assert.equal(view.appointment.history.length, 1);

  assert.throws(
    () => sys.signReschedule({ offerId: offer.offerId, residentId: "R1", window: [T(60), T(70)], at: T(36) }),
    (err) => err.code === "window_not_offered",
  );
});

test("资质按工种+区域+有效期生效，跨区域或过期均不授权", () => {
  const { sys, T } = buildWorld();
  assert.ok(sys.qualificationHoldsAt("W1", "repair", "R-A", T(0)));
  assert.equal(sys.qualificationHoldsAt("W1", "repair", "R-B", T(0)), null);
  assert.equal(sys.qualificationHoldsAt("W1", "repair", "R-A", T(101)), null);
  assert.equal(sys.qualificationHoldsAt("W1", "other_trade", "R-A", T(0)), null);
});

test("跨住户/跨工单复用授权被硬拒绝，同小区通行不构成另一户授权", () => {
  const { sys, badge, T, grant } = buildWorld();
  const env = badge.record({
    messageId: "m-cross", type: "action_recorded", stepCode: "safe_close",
    orderId: "O-OTHER", householdId: "H-OTHER", grantId: grant.grantId, observedAt: T(8),
    payload: { probe: true },
  });
  const result = badge.send(env, T(8));
  assert.equal(result.status, "rejected");
  assert.ok(result.reasons.includes("scope_order_mismatch"));
  // 原工单没有产生任何来自该探针的分段
  const view = sys.buildOrderView("O1", T(9));
  assert.equal(view.segments.length, 0);
});

test("乱序到达的事件仍按观察时间/序号归并，重复 messageId 去重", () => {
  const { sys, badge, T } = buildWorld();
  const attId = "att-start";
  sys.recordAttestation({ attestationId: attId, at: T(6), residentId: "R1", orderId: "O1", type: ATTESTATION.IDENTITY_SCOPE_CONFIRM, workerId: "W1", badgeId: "B1" });

  const e2 = badge.record({ messageId: "m-seq2", type: "visit_started", stepCode: "start", orderId: "O1", householdId: "H1", grantId: sys.latestGrantForOrder("O1").grantId, observedAt: T(9), sequence: 2, payload: { attestationId: attId } });
  const e1 = badge.record({ messageId: "m-seq1", type: "visit_started", stepCode: "start", orderId: "O1", householdId: "H1", grantId: sys.latestGrantForOrder("O1").grantId, observedAt: T(7), sequence: 1, payload: { attestationId: attId } });
  // 先收 seq2 再收 seq1（乱序）
  assert.equal(badge.send(e2, T(10)).status, "verified");
  assert.equal(badge.send(e1, T(10)).status, "verified");
  // 重复投递 e1（新封装 id）
  const dup = badge.redeliver("m-seq1", T(11));
  assert.equal(dup.status, "duplicate");

  const view = sys.buildOrderView("O1", T(12));
  assert.equal(view.segments.filter((s) => s.stepCode === "start").length, 2);
  assert.deepEqual(view.segments.map((s) => s.messageId), ["m-seq1", "m-seq2"]);
});

test("伪造签名的事件被拒绝；同 messageId 不同内容判为冲突待核", () => {
  const { sys, badge, T } = buildWorld();
  const env = badge.record({ messageId: "m-forge", type: "visit_started", stepCode: "start", orderId: "O1", householdId: "H1", grantId: sys.latestGrantForOrder("O1").grantId, observedAt: T(7) });
  env.signature = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"; // 破坏签名
  const forged = sys.ingestEnvelope(env, { receivedAt: T(8) });
  assert.equal(forged.status, "rejected");
  assert.equal(forged.reason, "bad_signature");

  // 同一 messageId、不同签名核心内容 → 冲突证据进入待核
  const a = badge.record({ messageId: "m-conflict", type: "visit_started", stepCode: "start", orderId: "O1", householdId: "H1", grantId: sys.latestGrantForOrder("O1").grantId, observedAt: T(7) });
  badge.send(a, T(8));
  const b = badge.record({ messageId: "m-conflict", type: "visit_started", stepCode: "start", orderId: "O1", householdId: "H1", grantId: sys.latestGrantForOrder("O1").grantId, observedAt: T(9) });
  // 手工复用 messageId 但内容不同：直接以新封装提交（fingerprint 不同）
  b.envelopeId = "env-conflict-2";
  const conflict = sys.ingestEnvelope(b, { receivedAt: T(10) });
  assert.equal(conflict.status, "pending");
  const ev = sys.evidence.get(conflict.evidenceId);
  assert.ok(ev.reasons.includes("message_id_conflict"));
});

test("结单条件：全部步骤已验证 + 住户交付见证；待核证据复核采纳后才计入", () => {
  const { sys, badge, T } = buildWorld();
  const grantId = sys.latestGrantForOrder("O1").grantId;
  sys.recordAttestation({ attestationId: "att-s", at: T(6), residentId: "R1", orderId: "O1", type: ATTESTATION.IDENTITY_SCOPE_CONFIRM, workerId: "W1", badgeId: "B1" });
  const start = badge.record({ messageId: "m-start", type: "visit_started", stepCode: "start", orderId: "O1", householdId: "H1", grantId, observedAt: T(7), payload: { attestationId: "att-s" } });
  badge.send(start, T(7));

  // 收尾动作缺少住户确认 → 待核，不能结单
  const close = badge.record({ messageId: "m-close-raw", type: "action_recorded", stepCode: "safe_close", orderId: "O1", householdId: "H1", grantId, observedAt: T(12) });
  const closeResult = badge.send(close, T(12));
  assert.equal(closeResult.status, "pending");
  assert.throws(() => sys.closeOrder("O1", { at: T(13) }), (err) => err.code === "closure_requirements_missing");
  assert.equal(sys.buildOrderView("O1", T(13)).bucket, BUCKET.EVIDENCE_PENDING);

  // 调度复核采纳该事实 + 住户交付见证后可以结单
  sys.reviewEvidence(closeResult.evidenceId, { decision: "accept", reviewerId: "desk", at: T(14) });
  sys.recordAttestation({ attestationId: "att-d", at: T(15), residentId: "R1", orderId: "O1", type: ATTESTATION.DELIVERY_WITNESS, workerId: "W1", result: "confirmed", payload: { confirmedSteps: ["start", "safe_close"] } });
  const closure = sys.closeOrder("O1", { actorId: "desk", at: T(16) });
  assert.equal(closure.segments.length, 2);
  assert.equal(closure.witnesses.length, 1);
  assert.equal(sys.buildOrderView("O1", T(17)).bucket, BUCKET.DELIVERED);
  // 结单幂等
  const again = sys.closeOrder("O1", { at: T(18) });
  assert.equal(again.closureId, closure.closureId);
});

test("已在住户确认下开始的会话，普通断网不影响收尾继续判定", () => {
  const { sys, badge, T } = buildWorld();
  sys.recordAttestation({ at: T(6), residentId: "R1", orderId: "O1", type: ATTESTATION.IDENTITY_SCOPE_CONFIRM, workerId: "W1", badgeId: "B1" });
  const start = badge.record({ messageId: "m-start2", type: "visit_started", stepCode: "start", orderId: "O1", householdId: "H1", grantId: sys.latestGrantForOrder("O1").grantId, observedAt: T(7), payload: {} });
  badge.send(start, T(7));
  // 网络中断：后端查询时不传入任何网络状态，canContinueWrapup 仍为 true
  const ctx = sys.workerContext("W1", T(8));
  const access = ctx.access.find((a) => a.orderId === "O1");
  assert.equal(access.canEnter, true);
  assert.equal(access.canContinueWrapup, true);
  assert.equal(sys.buildOrderView("O1", T(8)).bucket, BUCKET.WRAPUP_CONTINUABLE);
});

test("工牌侧可独立验签后台授权；篡改授权内容后验签失败", () => {
  const { badge, grant } = buildWorld();
  assert.equal(badge.verifyGrantOnDevice(grant), true);
  const tampered = { ...grant, scopeSteps: ["start", "safe_close", "meter_check"] };
  assert.equal(badge.verifyGrantOnDevice(tampered), false);
});
