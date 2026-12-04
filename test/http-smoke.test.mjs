import test from "node:test";
import assert from "node:assert/strict";
import { createServer, listen } from "../src/server/server.mjs";
import { DomainSystem } from "../src/core/system.mjs";
import { Clock } from "../src/core/clock.mjs";
import { BadgeSim } from "../src/replay/badge-sim.mjs";
import { ATTESTATION } from "../src/core/model.mjs";

async function startTestServer(system) {
  const server = createServer(system);
  const info = await listen(server, 0, "127.0.0.1");
  return { server, base: info.url };
}

test("HTTP 服务：健康检查、控制台页面、看板与 404 路由", async () => {
  const system = new DomainSystem({ clock: new Clock() });
  const { server, base } = await startTestServer(system);
  try {
    const health = await (await fetch(`${base}/api/health`)).json();
    assert.equal(health.ok, true);

    const html = await (await fetch(`${base}/`)).text();
    assert.match(html, /授权与服务见证台/);
    assert.match(html, /调度看板/);

    const board = await (await fetch(`${base}/api/board`)).json();
    assert.deepEqual(board.buckets, { entry_allowed: 0, wrapup_continuable: 0, evidence_pending: 0, delivered: 0, blocked: 0 });

    const missing = await fetch(`${base}/api/nope`);
    assert.equal(missing.status, 404);
    const body = await missing.json();
    assert.equal(body.error, "route_not_found");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("HTTP 全链路：登记工单→派发→住户确认→工牌签名回传→看板分桶→住户核验", async () => {
  const clock = new Clock();
  const system = new DomainSystem({ clock });
  system.registerPerson({ id: "W9", kind: "worker", label: "http 维修员" });
  system.registerPerson({ id: "R9", kind: "resident_witness", label: "http 住户" });
  system.registerHousehold({ id: "H9", residentId: "R9", regionCode: "RJ-9" });
  system.addQualification({ id: "Q9", workerId: "W9", tradeCode: "safe_close", regionCode: "RJ-9", validFrom: clock.now() - 86400000, validTo: clock.now() + 30 * 86400000 });
  const badge = new BadgeSim(system, { badgeId: "B9", workerId: "W9", epoch: 1, keyId: "K9", clock });

  const { server, base } = await startTestServer(system);
  try {
    // 创建工单
    const orderRes = await fetch(`${base}/api/orders`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({
        orderId: "WO-HTTP-9", householdId: "H9", residentId: "R9", regionCode: "RJ-9",
        requiredSteps: [{ code: "start", label: "开始" }, { code: "safe_close", label: "收尾", qualTrade: "safe_close" }],
      }),
    });
    assert.equal(orderRes.status, 201);

    // 派发（HTTP 入口）
    const dispatchRes = await fetch(`${base}/api/dispatch`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ orderId: "WO-HTTP-9", workerId: "W9", badgeId: "B9", steps: ["start", "safe_close"] }),
    });
    assert.equal(dispatchRes.status, 201);
    const { grant } = await dispatchRes.json();
    assert.ok(grant.signature);

    // 住户通过工牌确认身份与范围（住户入口）
    const attRes = await fetch(`${base}/api/resident/attest`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ residentId: "R9", orderId: "WO-HTTP-9", type: ATTESTATION.IDENTITY_SCOPE_CONFIRM, workerId: "W9", badgeId: "B9" }),
    });
    assert.equal(attRes.status, 201);
    const att = await attRes.json();

    // 工牌离线记录开始事件并经 HTTP 回传（真实 Ed25519 签名）
    const env = badge.record({
      messageId: "m-http-start", type: "visit_started", stepCode: "start",
      orderId: "WO-HTTP-9", householdId: "H9", grantId: grant.grantId,
      payload: { attestationId: att.attestationId },
    });
    const eventsRes = await fetch(`${base}/api/badge/events`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ envelopes: [env] }),
    });
    assert.equal(eventsRes.status, 200);
    const eventsBody = await eventsRes.json();
    assert.equal(eventsBody.results[0].status, "verified");

    // 看板：已开始、收尾未完成 → 可继续收尾
    const board = await (await fetch(`${base}/api/board`)).json();
    const order = board.orders.find((o) => o.orderId === "WO-HTTP-9");
    assert.equal(order.bucket, "wrapup_continuable");

    // 维修员上下文
    const ctx = await (await fetch(`${base}/api/worker/W9/context`)).json();
    const access = ctx.access.find((a) => a.orderId === "WO-HTTP-9");
    assert.equal(access.canEnter, true);
    assert.equal(access.canContinueWrapup, true);

    // 未完成交付见证前结单被拒
    const closeBlocked = await fetch(`${base}/api/orders/WO-HTTP-9/close`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    assert.equal(closeBlocked.status, 409);
    const blockedBody = await closeBlocked.json();
    assert.equal(blockedBody.error, "closure_requirements_missing");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("HTTP 演示模式：交接 A 数据的住户核验档案完整可核对", async () => {
  // 动态导入避免与其它测试进程的计时相互影响
  const { runHandoverBranch } = await import("../src/replay/handover-runner.mjs");
  const result = runHandoverBranch("A");
  const { server, base } = await startTestServer(result.sys);
  try {
    const verify = await (await fetch(`${base}/api/resident/resident-O/verify/O`)).json();
    assert.equal(verify.verifiable, true, verify.checks.filter((c) => !c.ok).map((c) => c.name).join(","));
    const board = await (await fetch(`${base}/api/board`)).json();
    const o = board.orders.find((x) => x.orderId === "O");
    const p = board.orders.find((x) => x.orderId === "P");
    assert.equal(o.bucket, "delivered");
    assert.equal(p.bucket, "delivered");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
