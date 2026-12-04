import test from "node:test";
import assert from "node:assert/strict";
import { runHandoverBranch, runHandoverAll, loadHandoverScenario } from "../src/replay/handover-runner.mjs";

const scenario = loadHandoverScenario();

test("交接资料包含共用前序与两个分支", () => {
  assert.equal(scenario.branches.length, 2);
  assert.ok(scenario.before.length >= 9);
  assert.ok(scenario.commonFollowup.length >= 5);
  assert.match(scenario.contract.first, /O/);
  assert.match(scenario.contract.second, /P/);
});

for (const branchKey of ["A", "B"]) {
  test(`交接分支 ${branchKey}：全部验收检查通过`, () => {
    const result = runHandoverBranch(branchKey, scenario);
    const failed = result.checks.filter((c) => !c.ok);
    assert.deepEqual(failed, [], `失败检查：${failed.map((f) => `${f.name}（${f.detail}）`).join("；")}`);
    assert.equal(result.allPassed, true);
  });
}

test("两支从同一份现场资质/同意/旧牌回报独立办理，结果互不污染", () => {
  const { A, B } = runHandoverAll(scenario);
  // 两个世界各自独立：A 无交接，B 有一条生效交接
  assert.equal(A.views.O.handovers.length, 0);
  assert.equal(B.views.O.handovers.length, 1);
  assert.equal(A.sys.orders.get("O").ownerWorkerId, "S1");
  assert.equal(B.sys.orders.get("O").ownerWorkerId, "S2");
  // 资质事实一致：计量/短检仅 S2
  for (const r of [A, B]) {
    const T = (m) => r.sys.clock.at(m);
    assert.ok(r.sys.qualificationHoldsAt("S2", "meter_inspect", "BLDG-7", T(29)));
    assert.ok(r.sys.qualificationHoldsAt("S2", "short_inspect", "BLDG-7", T(29)));
    assert.equal(r.sys.qualificationHoldsAt("S1", "meter_inspect", "BLDG-7", T(29)), null);
  }
});

test("路径A：两户均无需改期；O 由 S1 负责到底并保留两人见证，P 兑现原 30-31 预约", () => {
  const A = runHandoverBranch("A", scenario);
  const { O, P } = A.views;
  assert.equal(O.bucket, "delivered");
  assert.equal(P.bucket, "delivered");
  assert.ok(O.closedAt && P.closedAt);

  const oWorkers = new Set(O.segments.map((s) => s.workerId));
  assert.deepEqual([...oWorkers].sort(), ["S1", "S2"]);
  const s2OSteps = O.segments.filter((s) => s.workerId === "S2").map((s) => s.stepCode);
  assert.deepEqual(s2OSteps, ["meter_check"]);
  const s1OSteps = O.segments.filter((s) => s.workerId === "S1").map((s) => s.stepCode).sort();
  assert.deepEqual(s1OSteps, ["key_operation", "safe_close", "start", "start"]); // 含 28 分迟报 start

  // 最终签收 S1、S2 均在场；开场确认与收尾确认分别保留
  assert.deepEqual(O.deliveryWitnesses[0].payload.present, ["S1", "S2"]);
  assert.ok(O.attestations.some((a) => a.attestationId === "att-o-start" && a.workerId === "S1"));
  assert.ok(O.attestations.some((a) => a.attestationId === "att-o-close-A" && a.workerId === "S1"));

  // P 保持原承诺窗口，S2 一人办理
  assert.equal(P.appointment.status, "confirmed");
  assert.equal(P.appointment.history.length, 0);
  assert.equal(P.segments.every((s) => s.workerId === "S2"), true);
  assert.equal(P.segments.length, 2);
  assert.equal(P.deliveryWitnesses[0].attestationId, "att-p-delivery-A");

  // 旧工牌迟报归入旧阶段且裁决有效
  const late = [...A.sys.evidence.values()].find((e) => e.messageId === "msg-s1-late-start-28");
  assert.equal(late.status, "verified");
  assert.equal(late.observedAt, A.sys.clock.at(28, 30));
  assert.equal(late.receivedAt, A.sys.clock.at(34, 0));

  // 住户核对档案可完整验证
  const verify = A.sys.residentVerify("resident-O", "O", A.sys.clock.at(38));
  assert.equal(verify.verifiable, true, verify.checks.filter((c) => !c.ok).map((c) => c.name).join(","));
});

test("路径B：O 当场见证交接由 S2 接住剩余收尾；P 经签署改约到 36-38 后按新时段办理", () => {
  const B = runHandoverBranch("B", scenario);
  const { O, P } = B.views;
  assert.equal(O.bucket, "delivered");
  assert.equal(P.bucket, "delivered");

  const ho = O.handovers[0];
  assert.equal(ho.fromWorkerId, "S1");
  assert.equal(ho.toWorkerId, "S2");
  assert.deepEqual(ho.remainingSteps, ["safe_close", "meter_check"]);
  assert.equal(ho.witnessResidentId, "resident-O");

  // 旧授权终止、新授权精确覆盖剩余范围；切换无时序空隙
  const T = (m, s = 0) => B.sys.clock.at(m, s);
  assert.equal(B.sys.grantStateAt(B.refs.gO2, T(29, 51)), "active");
  assert.equal(B.sys.grantStateAt(B.refs.gO, T(29, 51)), "superseded");
  assert.equal(B.sys.activeGrantsForOrder("O", T(29, 51)).some((g) => g.grantId === B.refs.gO2.grantId), true);
  assert.equal(B.sys.activeGrantsForOrder("O", T(29, 51)).some((g) => g.grantId === B.refs.gO.grantId), false);

  // 分段归属：旧阶段 S1（含交接停手边界证据），新阶段 S2
  const s1Steps = O.segments.filter((s) => s.workerId === "S1").map((s) => s.stepCode).sort();
  assert.deepEqual(s1Steps, ["key_operation", "start", "start"]);
  const s2Steps = O.segments.filter((s) => s.workerId === "S2").map((s) => s.stepCode).sort();
  assert.deepEqual(s2Steps, ["meter_check", "safe_close"]);
  const stop = [...B.sys.evidence.values()].find((e) => e.messageId === "msg-s1-handover-stop");
  assert.equal(stop.status, "verified");
  assert.equal(stop.authorityMode, "handover_boundary");
  assert.equal(stop.linkedAttestationId, ho.witnessAttestationId);

  // O 最终见证在场仅 S2，结单摘要含交接链
  assert.deepEqual(O.deliveryWitnesses[0].payload.present, ["S2"]);
  assert.equal(B.closures.O.handovers.length, 1);

  // P 改期：签署后新承诺生效且保留原时段历史；原重叠窗口无实际办理
  assert.equal(P.appointment.status, "moved_confirmed");
  assert.equal(P.appointment.start, T(36));
  assert.equal(P.appointment.end, T(38));
  assert.equal(P.appointment.history[0].start, T(30));
  assert.equal(P.appointment.history[0].end, T(31));
  const pEarly = [...B.sys.evidence.values()].filter((e) => e.orderId === "P" && e.observedAt < T(32));
  assert.equal(pEarly.length, 0);
  assert.equal(P.segments.every((s) => s.workerId === "S2" && s.observedAt >= T(36)), true);
  assert.equal(P.deliveryWitnesses[0].attestationId, "att-p-delivery-B");

  // 时间占用不重叠
  const oLastS2 = Math.max(...O.segments.filter((s) => s.workerId === "S2").map((s) => s.observedAt));
  assert.ok(P.appointment.start > oLastS2);
});

test("两支都拒绝跨户扩展与角色错配探针，重复消息去重", () => {
  for (const key of ["A", "B"]) {
    const r = runHandoverBranch(key, scenario);
    assert.equal(r.refs.probeCross.status, "rejected");
    assert.ok(r.refs.probeCross.reasons?.includes("scope_order_mismatch") || r.refs.probeCross.reason === "scope_order_mismatch");
    assert.equal(r.refs.probeActor.status, "rejected");
    assert.equal(r.refs.meterDuplicate.status, "duplicate");
    const meterId = key === "A" ? "msg-s2-meter-A" : "msg-s2-meter-B";
    assert.equal([...r.sys.evidence.values()].filter((e) => e.messageId === meterId).length, 1);
  }
});
