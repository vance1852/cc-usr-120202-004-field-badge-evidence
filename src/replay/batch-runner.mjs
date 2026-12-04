import fs from "node:fs";
import { DomainSystem } from "../core/system.mjs";
import { Clock } from "../core/clock.mjs";
import { BadgeSim } from "./badge-sim.mjs";
import { generateEd25519KeyPair, signEd25519 } from "../core/crypto-kit.mjs";
import { stableStringify } from "../core/canonical.mjs";

export function loadBatchFile(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

/**
 * 执行声明式批次（fixtures/*-batch.json）。
 * 批次描述人员/资质/工牌/工单与脚本步骤；本解释器把每个步骤映射到 DomainSystem 用例
 * 或工牌模拟器，因此“另一批数据”无需改代码即可走通完整业务链。
 */
export function runBatch(batch, options = {}) {
  const base = options.baseMs ?? Date.parse(batch.clockBase);
  const clock = new Clock(Number.isFinite(base) ? base : Date.now());
  clock.set(clock.baseMs);
  const T = (minute, second = 0) => clock.at(minute, second);
  const sys = new DomainSystem({ clock });
  const log = [];
  const refs = {
    grants: new Map(), // `${orderId}:${workerId}` -> latest grant
    attestations: new Map(), // as -> attestationId
    sims: new Map(), // badgeId -> BadgeSim
    residentKeys: new Map(), // residentId -> KeyPair
    envs: new Map(), // messageId -> envelope
    offers: new Map(), // orderId -> offer
    stepResults: [],
  };

  const stepTime = (step) => T(step.at ?? 0, step.sec ?? 0);
  const logStep = (step, output, extra = {}) => {
    const entry = { do: step.do, at: step.at ?? null, output, ...extra };
    log.push(entry);
    refs.stepResults.push({ step, output });
    return output;
  };

  for (const person of batch.people ?? []) {
    sys.registerPerson({ id: person.id, kind: person.role ?? "worker", label: person.label ?? person.id });
    if (person.role === "resident_witness" || person.role === "resident") {
      const kp = generateEd25519KeyPair();
      sys.registerResidentKey(person.id, kp.publicKey);
      refs.residentKeys.set(person.id, kp);
    }
  }
  for (const h of batch.households ?? []) {
    sys.registerHousehold({ id: h.id, residentId: h.residentId, regionCode: h.regionCode, address: h.address ?? "" });
  }
  for (const q of batch.qualifications ?? []) {
    const validFrom = q.validFrom ?? (q.validFromMin !== undefined ? T(q.validFromMin) : clock.baseMs - 86400000);
    const validTo = q.validTo ?? (q.validToMin !== undefined ? T(q.validToMin) : clock.baseMs + 30 * 86400000);
    sys.addQualification({
      id: q.id,
      workerId: q.workerId,
      tradeCode: q.tradeCode,
      regionCode: q.regionCode,
      validFrom,
      validTo,
      status: q.status ?? "active",
      at: validFrom,
    });
  }
  for (const b of batch.badges ?? []) {
    const sim = new BadgeSim(sys, { badgeId: b.badgeId, workerId: b.workerId, epoch: b.epoch ?? 1, keyId: b.keyId, clock });
    refs.sims.set(b.badgeId, sim);
  }
  for (const o of batch.orders ?? []) {
    sys.createOrder({
      orderId: o.orderId,
      householdId: o.householdId,
      residentId: o.residentId,
      regionCode: o.regionCode,
      title: o.title ?? o.orderId,
      requiredSteps: o.requiredSteps ?? [],
      appointment: o.appointment ?? null,
      at: T(0),
    });
  }

  const resolveGrant = (spec) => {
    if (!spec) throw new Error("缺少 grant 引用");
    if (spec.grantId) {
      const g = sys.grants.get(spec.grantId);
      if (!g) throw new Error(`授权不存在：${spec.grantId}`);
      return g;
    }
    if (spec.grantRef) {
      const g = refs.grants.get(spec.grantRef);
      if (!g) {
        const [orderId, workerId] = spec.grantRef.split(":");
        const found = [...sys.grants.values()].filter((x) => x.orderId === orderId && x.workerId === workerId);
        if (!found.length) throw new Error(`授权引用未找到：${spec.grantRef}`);
        return found.sort((a, b) => a.issuedAt - b.issuedAt)[found.length - 1];
      }
      return g;
    }
    throw new Error("grant 引用需要 grantId 或 grantRef");
  };

  const attachAttestationRef = (payload = {}) => {
    if (payload?.attestationRef && !payload.attestationId) {
      const id = refs.attestations.get(payload.attestationRef);
      if (!id) throw new Error(`签收引用不存在：${payload.attestationRef}`);
      return { ...payload, attestationId: id };
    }
    return payload;
  };

  for (const step of batch.script ?? []) {
    const at = stepTime(step);
    clock.set(at);
    switch (step.do) {
      case "dispatch": {
        const g = sys.issueGrant({
          orderId: step.orderId,
          workerId: step.workerId,
          badgeId: step.badgeId,
          steps: step.steps,
          at,
          reason: step.reason ?? "batch dispatch",
        });
        refs.grants.set(`${step.orderId}:${step.workerId}`, g);
        logStep(step, { grantId: g.grantId, scopeSteps: g.scopeSteps });
        break;
      }
      case "dispatch-expect-error": {
        let code = null;
        let message = "";
        try {
          const g = sys.issueGrant({
            orderId: step.orderId,
            workerId: step.workerId,
            badgeId: step.badgeId,
            steps: step.steps,
            at,
            reason: step.reason ?? "negative probe",
          });
          refs.grants.set(`${step.orderId}:${step.workerId}`, g);
        } catch (err) {
          code = err.code;
          message = err.message;
        }
        logStep(step, { expectedCode: step.expectCode, code, message, ok: code === step.expectCode });
        break;
      }
      case "reassign": {
        const r = sys.reassignOrder({
          orderId: step.orderId,
          toWorkerId: step.toWorkerId,
          badgeId: step.badgeId,
          steps: step.steps,
          at,
          reason: step.reason ?? "reassignment",
        });
        refs.grants.set(`${step.orderId}:${step.toWorkerId}`, r.newGrant);
        logStep(step, { oldGrantId: r.oldGrant?.grantId ?? null, newGrantId: r.newGrant.grantId, scopeSteps: r.newGrant.scopeSteps });
        break;
      }
      case "qual-change": {
        const q = sys.changeQualification(step.qualId, { status: step.status, at, reason: step.reason ?? "" });
        logStep(step, { qualId: q.id, status: step.status, reason: step.reason ?? "" });
        break;
      }
      case "badge-state": {
        const b = sys.setBadgeState(step.badgeId, { keyStatus: step.keyStatus, status: step.status, at, reason: step.reason ?? "" });
        logStep(step, { badgeId: b.badgeId, keyStatus: b.keyStatus, status: b.status, reason: step.reason ?? "" });
        break;
      }
      case "badge-sync":
        logStep(step, refs.sims.get(step.badgeId).sync(at));
        break;
      case "attest": {
        const pair = refs.residentKeys.get(step.residentId);
        let proof = null;
        if (pair && step.proof !== false) {
          proof = signEd25519(
            pair.privateKey,
            stableStringify({
              at,
              residentId: step.residentId,
              orderId: step.orderId,
              type: step.type,
              workerId: step.workerId ?? null,
              stepCode: step.stepCode ?? null,
              result: step.result ?? null,
            }),
          );
        }
        const att = sys.recordAttestation({
          attestationId: step.as ? `att-${step.as}` : undefined,
          at,
          residentId: step.residentId,
          orderId: step.orderId,
          type: step.type,
          workerId: step.workerId ?? null,
          badgeId: step.badgeId ?? null,
          stepCode: step.stepCode ?? null,
          result: step.result ?? null,
          payload: step.payload ?? {},
          proof,
        });
        if (step.as) refs.attestations.set(step.as, att.attestationId);
        logStep(step, { attestationId: att.attestationId });
        break;
      }
      case "offer": {
        const offer = sys.offerReschedule({
          orderId: step.orderId,
          windows: (step.windows ?? []).map((w) => [T(w[0], w[1] ?? 0), T(w[2] ?? w[1], w[3] ?? 0)]),
          at,
          offeredBy: step.offeredBy ?? "scheduler",
        });
        refs.offers.set(step.orderId, offer);
        logStep(step, { offerId: offer.offerId });
        break;
      }
      case "sign-move": {
        const offer = refs.offers.get(step.orderId) ?? sys.offers.get(step.offerId);
        const win = [T(step.window[0]), T(step.window[1])];
        const pair = refs.residentKeys.get(step.residentId);
        const proof = pair ? signEd25519(pair.privateKey, stableStringify({ offerId: offer.offerId, window: win, at })) : null;
        const out = sys.signReschedule({ offerId: offer.offerId, residentId: step.residentId, window: win, at, proof });
        logStep(step, { offerId: out.offerId, appointment: out.status });
        break;
      }
      case "badge-record": {
        const sim = refs.sims.get(step.badgeId);
        let grant;
        if (step.grantId || step.grantRef) {
          grant = resolveGrant({ grantId: step.grantId, grantRef: step.grantRef });
        } else {
          // 缺省：工牌使用自己在该工单上签发的最新能力（离线记录时所依赖的授权）
          const mine = [...sys.grants.values()]
            .filter((g) => g.orderId === step.orderId && g.badgeId === step.badgeId)
            .sort((a, b) => a.issuedAt - b.issuedAt);
          grant = mine[mine.length - 1];
          if (!grant) throw new Error(`工牌 ${step.badgeId} 在工单 ${step.orderId} 上没有可用授权`);
        }
        const order = sys.orders.get(step.orderId);
        const env = sim.record({
          messageId: step.messageId,
          type: step.type,
          stepCode: step.stepCode ?? null,
          orderId: step.orderId,
          householdId: step.householdId ?? order?.householdId,
          grantId: grant.grantId,
          observedAt: T(step.observedAt ?? step.at, step.observedSec ?? step.sec ?? 0),
          sequence: step.seq,
          payload: attachAttestationRef(step.payload ?? {}),
          snapshotRevision: step.snapshotRevision,
        });
        refs.envs.set(env.messageId, env);
        logStep(step, { messageId: env.messageId, sequence: env.sequence, observedAt: env.observedAt });
        break;
      }
      case "badge-send": {
        const env = refs.envs.get(step.messageId) ?? [...refs.sims.values()].map((s) => s.sent.get(step.messageId)).find(Boolean);
        if (!env) throw new Error(`未找到待发送消息：${step.messageId}`);
        const sim = refs.sims.get(env.deviceId);
        const result = sim.send(env, at, { transport: step.transport ?? "network" });
        logStep(step, result);
        break;
      }
      case "badge-flush": {
        const results = refs.sims.get(step.badgeId).flush(at, { transport: step.transport ?? "offline_batch_reconnect" });
        logStep(step, results);
        break;
      }
      case "badge-redeliver": {
        const sim = [...refs.sims.values()].find((s) => s.sent.has(step.messageId));
        if (!sim) throw new Error(`未知消息无法重投：${step.messageId}`);
        const result = sim.redeliver(step.messageId, at);
        logStep(step, result);
        break;
      }
      case "relay": {
        const fromSim = refs.sims.get(step.fromBadgeId);
        const envs = (step.records ?? []).map((rec) => {
          const grant = resolveGrant({ grantId: rec.grantId, grantRef: rec.grantRef });
          const order = sys.orders.get(rec.orderId);
          return fromSim.record({
            messageId: rec.messageId,
            type: rec.type,
            stepCode: rec.stepCode ?? null,
            orderId: rec.orderId,
            householdId: rec.householdId ?? order?.householdId,
            grantId: grant.grantId,
            observedAt: T(rec.observedAt ?? step.at, rec.observedSec ?? 0),
            sequence: rec.seq,
            payload: rec.payload ?? {},
          });
        });
        const results = sys.ingestBatch(envs, { receivedAt: at, relayBadgeId: step.viaBadgeId, transport: "replacement_relay" });
        logStep(step, results);
        break;
      }
      case "close": {
        const closure = sys.closeOrder(step.orderId, { actorId: step.actorId ?? "dispatcher", at });
        logStep(step, { closureId: closure.closureId, segments: closure.segments.length, witnesses: closure.witnesses.length });
        break;
      }
      case "review": {
        const ev = [...sys.evidence.values()].find((e) => e.messageId === step.messageId);
        if (!ev) throw new Error(`待复核证据不存在：${step.messageId}`);
        const out = sys.reviewEvidence(ev.evidenceId, { decision: step.decision, reviewerId: step.reviewerId ?? "dispatcher-01", note: step.note ?? "", at });
        logStep(step, { evidenceId: out.evidenceId, status: out.status });
        break;
      }
      case "presence":
        logStep(step, sys.recordPresence({ at, workerId: step.workerId, residentId: step.residentId, orderId: step.orderId, location: step.location ?? "", kind: step.kind ?? "presence" }));
        break;
      default:
        throw new Error(`批次脚本未知步骤：${step.do}`);
    }
  }

  return { batch, sys, clock, T, refs, log };
}

/** 打印批次执行日志摘要（CLI 用）。 */
export function formatBatchLog(ctx) {
  const lines = [];
  lines.push(`批次 ${ctx.batch.batchId} 执行 ${ctx.log.length} 个脚本步骤`);
  for (const entry of ctx.log) {
    let detail = "";
    if (entry.do === "dispatch" || entry.do === "reassign") detail = `${entry.output?.grantId ?? entry.output?.newGrantId ?? ""} [${(entry.output?.scopeSteps ?? []).join(",")}]`;
    else if (entry.do === "dispatch-expect-error") detail = `期望 ${entry.output?.expectedCode} / 实际 ${entry.output?.code} ${entry.output?.ok ? "✓" : "✗"}`;
    else if (entry.do === "badge-record") detail = entry.output?.messageId;
    else if (Array.isArray(entry.output)) detail = entry.output.map((r) => `${r.messageId}:${r.status}${r.reasons?.length ? `(${r.reasons.join("|")})` : ""}`).join(" ; ");
    else if (entry.output && typeof entry.output === "object" && "status" in entry.output && "messageId" in entry.output) detail = `${entry.output.messageId ?? ""} ${entry.output.status}${entry.output.reasons?.length ? `(${entry.output.reasons.join("|")})` : ""}`;
    else if (entry.do === "close") detail = `closure ${entry.output?.closureId} segments=${entry.output?.segments}`;
    else if (entry.do === "qual-change") detail = `${entry.output?.id ?? ""} → ${entry.output?.status ?? ""}`;
    else if (entry.do === "badge-state") detail = `${entry.output?.badgeId ?? ""} key=${entry.output?.keyStatus ?? ""} status=${entry.output?.status ?? ""}`;
    lines.push(`  T+${entry.at ?? "-"}分 ${entry.do} ${detail}`.trim());
  }
  const board = ctx.sys.board(ctx.clock.now());
  lines.push("最终看板分桶：" + Object.entries(board.buckets).map(([k, v]) => `${k}=${v}`).join(" "));
  for (const o of board.orders) lines.push(`  ${o.orderId} → ${o.bucketLabel}（${o.bucket}）负责人=${o.ownerLabel ?? "—"} 待核=${o.pendingCount} 结单=${o.closedAt ? "是" : "否"}`);
  if (board.reviewQueue.length) lines.push("待核队列：" + board.reviewQueue.map((e) => `${e.messageId}@${e.orderId}[${e.pendingReason ?? e.reasons.join("|")}]`).join("；"));
  return lines.join("\n");
}
