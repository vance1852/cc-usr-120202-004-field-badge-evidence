import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DomainSystem } from "../core/system.mjs";
import { Clock } from "../core/clock.mjs";
import { BadgeSim } from "./badge-sim.mjs";
import { generateEd25519KeyPair, signEd25519 } from "../core/crypto-kit.mjs";
import { stableStringify } from "../core/canonical.mjs";
import { ATTESTATION } from "../core/model.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const HANDOVER_SCENARIO_PATH = path.resolve(HERE, "../../handover-scenario.json");
/** 统一演练时钟基准：2026-12-04 09:00 (+08:00)，场景整数分钟映射到此后的分钟偏移。 */
export const HANDOVER_BASE_MS = Date.parse("2026-12-04T09:00:00+08:00");

export function loadHandoverScenario(file = HANDOVER_SCENARIO_PATH) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function makeChecks() {
  const checks = [];
  return {
    checks,
    ok(name, cond, detail = "") {
      checks.push({ name, ok: Boolean(cond), detail: typeof detail === "string" ? detail : safeJson(detail) });
    },
  };
}

function safeJson(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function residentProof(pair, payload) {
  return signEd25519(pair.privateKey, stableStringify(payload));
}

/**
 * 运行 handover-scenario.json 的一个分支（A=保留原维修员，B=当场见证移交新人）。
 * 每次运行都从同一份场景资料构建全新世界，保证两支独立验收、互不污染。
 */
export function runHandoverBranch(branchKey, scenario = loadHandoverScenario()) {
  const branch = scenario.branches[branchKey === "A" ? 0 : 1];
  if (!branch?.operatorAndActualEvents) throw new Error(`未知分支：${branchKey}`);
  const { checks, ok } = makeChecks();

  const clock = new Clock(HANDOVER_BASE_MS);
  clock.set(HANDOVER_BASE_MS);
  const T = (minute, second = 0) => clock.at(minute, second);
  const sys = new DomainSystem({ clock });

  // ---- 同一份现场身份与资质 ----
  sys.registerPerson({ id: "S1", kind: "worker", label: "维修员 S1（O 户原负责人）" });
  sys.registerPerson({ id: "S2", kind: "worker", label: "维修员 S2（同楼到场新人）" });
  sys.registerPerson({ id: "resident-O", kind: "resident_witness", label: "O 户住户" });
  sys.registerPerson({ id: "resident-P", kind: "resident_witness", label: "P 户住户" });
  sys.registerPerson({ id: "scheduler-desk", kind: "scheduler", label: "调度台" });
  sys.registerHousehold({ id: "HOUSE-O", residentId: "resident-O", regionCode: "BLDG-7", address: "同楼 第一户 O" });
  sys.registerHousehold({ id: "HOUSE-P", residentId: "resident-P", regionCode: "BLDG-7", address: "同楼 第二户 P" });

  const qualWindow = { validFrom: T(-60 * 24 * 7), validTo: T(60 * 24 * 30) };
  sys.addQualification({ id: "Q-S1-REPAIR", workerId: "S1", tradeCode: "gas_repair", regionCode: "BLDG-7", ...qualWindow, at: T(-1) });
  sys.addQualification({ id: "Q-S1-CLOSE", workerId: "S1", tradeCode: "safe_close", regionCode: "BLDG-7", ...qualWindow, at: T(-1) });
  sys.addQualification({ id: "Q-S2-METER", workerId: "S2", tradeCode: "meter_inspect", regionCode: "BLDG-7", ...qualWindow, at: T(-1) });
  sys.addQualification({ id: "Q-S2-SHORT", workerId: "S2", tradeCode: "short_inspect", regionCode: "BLDG-7", ...qualWindow, at: T(-1) });
  sys.addQualification({ id: "Q-S2-CLOSE", workerId: "S2", tradeCode: "safe_close", regionCode: "BLDG-7", ...qualWindow, at: T(-1) });

  const b1 = new BadgeSim(sys, { badgeId: "badge-S1-old", workerId: "S1", epoch: 1, keyId: "key-S1-old", clock });
  const b2 = new BadgeSim(sys, { badgeId: "badge-S2", workerId: "S2", epoch: 1, keyId: "key-S2", clock });
  const roPair = generateEd25519KeyPair();
  const rpPair = generateEd25519KeyPair();
  sys.registerResidentKey("resident-O", roPair.publicKey);
  sys.registerResidentKey("resident-P", rpPair.publicKey);

  // ---- 两份工单：O（收尾在途，含需 S2 资质的计量检查）与 P（已确认 S2 短检 30-31）----
  sys.createOrder({
    orderId: "O",
    householdId: "HOUSE-O",
    residentId: "resident-O",
    regionCode: "BLDG-7",
    title: "O 户燃气服务收尾（交接/保留两路径）",
    requiredSteps: [
      { code: "start", label: "开始与身份范围核验" },
      { code: "key_operation", label: "关键维修操作", qualTrade: "gas_repair" },
      { code: "safe_close", label: "安全收尾", qualTrade: "safe_close" },
      { code: "meter_check", label: "计量表具检查", qualTrade: "meter_inspect" },
    ],
    appointment: { start: T(24), end: T(34), status: "confirmed" },
    at: T(0),
  });
  sys.createOrder({
    orderId: "P",
    householdId: "HOUSE-P",
    residentId: "resident-P",
    regionCode: "BLDG-7",
    title: "P 户短时段入户检查",
    requiredSteps: [{ code: "short_inspection", label: "短时入户检查", qualTrade: "short_inspect" }],
    appointment: { start: T(30), end: T(31), status: "confirmed" },
    at: T(0),
  });

  const refs = { branchKey };

  // O 初始派给 S1：精确覆盖其有资质的三步；meter_check 不在其授权范围内。
  refs.gO = sys.issueGrant({
    orderId: "O",
    workerId: "S1",
    badgeId: "badge-S1-old",
    steps: ["start", "key_operation", "safe_close"],
    at: T(10),
    reason: "初始派单：O 户维修后收尾",
  });
  b1.sync(T(10));
  ok("工牌可离线验签后台授权能力", b1.verifyGrantOnDevice(refs.gO), "Ed25519 授权签名校验通过");

  // 世界基线：场景时钟之前 S1 已完成关键操作并有住户现场签收（旧阶段证据）。
  const attKey = sys.recordAttestation({
    attestationId: "att-o-keyop",
    at: T(18, 10),
    residentId: "resident-O",
    orderId: "O",
    type: ATTESTATION.STEP_CONFIRM,
    workerId: "S1",
    badgeId: "badge-S1-old",
    grantId: refs.gO.grantId,
    stepCode: "key_operation",
    payload: { note: "演练世界基线：关键操作已完成并签收" },
    proof: residentProof(roPair, { at: T(18, 10), residentId: "resident-O", orderId: "O", type: "step_confirm", workerId: "S1", stepCode: "key_operation", result: null }),
  });
  const keyOpEnv = b1.record({
    messageId: "msg-s1-keyop-baseline",
    type: "action_recorded",
    stepCode: "key_operation",
    orderId: "O",
    householdId: "HOUSE-O",
    grantId: refs.gO.grantId,
    observedAt: T(18, 20),
    sequence: 1,
    payload: { attestationId: attKey.attestationId, baseline: true },
  });
  refs.keyOpResult = b1.send(keyOpEnv, T(18, 21));

  // ---- 解释场景资料并生成有序脚本 ----
  const steps = [];
  const addStep = (at, fn) => steps.push({ at, emit: steps.length, fn });
  const C = { sys, clock, T, b1, b2, refs, roPair, rpPair, addStep, ok };

  for (const item of scenario.before) interpretBeforeItem(item, C);
  for (const item of scenario.commonFollowup) interpretArrayItem(item, C, "common");
  for (const item of branch.operatorAndActualEvents) interpretArrayItem(item, C, "branch");

  steps.sort((a, b) => a.at - b.at || a.emit - b.emit);
  const stepLog = [];
  for (const step of steps) {
    clock.set(step.at);
    try {
      const out = step.fn(C);
      stepLog.push({ at: step.at, ok: true, output: out ?? null });
    } catch (err) {
      stepLog.push({ at: step.at, ok: false, error: { code: err.code ?? "error", message: err.message } });
      throw err;
    }
  }

  // ---- 同一世界上的安全边界探针 ----
  runSecurityProbes(C);

  // 探针产生的待核项由调度复核驳回（演示复核流程并清空队列）。
  for (const ev of sys.evidence.values()) {
    if (ev.status === "pending" && ev.payload?.probe) {
      sys.reviewEvidence(ev.evidenceId, { decision: "reject", reviewerId: "scheduler-desk", note: "安全探针：违反授权边界的旧/跨单使用，驳回归档", at: T(38, 1) });
    }
  }

  // ---- 结单（必须满足证据 + 住户交付见证）----
  clock.set(T(38));
  refs.closures = {};
  for (const orderId of ["O", "P"]) {
    refs.closures[orderId] = sys.closeOrder(orderId, { actorId: "scheduler-desk", at: T(38, 0) });
  }

  const board = sys.board(T(38));
  const views = { O: sys.buildOrderView("O", T(38)), P: sys.buildOrderView("P", T(38)) };
  runBranchChecks(C, views, board);

  return {
    branchKey,
    expectedResult: branch.expectedUserVisibleResults,
    scenarioContract: scenario.contract,
    checks,
    allPassed: checks.every((c) => c.ok),
    board,
    views,
    closures: refs.closures,
    refs,
    stepLog,
    sys,
  };
}

// ---------------------------------------------------------------- 场景条目解释

function attestWithProof(C, fields, pair) {
  const payload = {
    at: fields.at,
    residentId: fields.residentId,
    orderId: fields.orderId,
    type: fields.type,
    workerId: fields.workerId ?? null,
    stepCode: fields.stepCode ?? null,
    result: fields.result ?? null,
  };
  return C.sys.recordAttestation({ ...fields, proof: residentProof(pair, payload) });
}

function interpretBeforeItem(item, C) {
  const { T, addStep } = C;
  if (Array.isArray(item)) return interpretArrayItem(item, C, "before-array");
  switch (item.kind) {
    case "resident-confirmed-start": {
      // [24] 住户通过 S1 旧工牌确认 O 的身份与范围 → 开始事件（在线，随后 27 离线）
      addStep(T(item.at, 0), (c) => {
        const att = attestWithProof(
          c,
          {
            attestationId: "att-o-start",
            at: T(item.at, 0),
            residentId: "resident-O",
            orderId: item.order,
            type: ATTESTATION.IDENTITY_SCOPE_CONFIRM,
            workerId: item.employee,
            badgeId: "badge-S1-old",
            grantId: c.refs.gO.grantId,
            payload: { scopeSteps: ["start", "key_operation", "safe_close"], via: "badge_resident_confirm" },
          },
          c.roPair,
        );
        c.refs.attOStart = att;
        const env = c.b1.record({
          messageId: "msg-s1-start-24",
          type: "visit_started",
          stepCode: "start",
          orderId: item.order,
          householdId: "HOUSE-O",
          grantId: c.refs.gO.grantId,
          observedAt: T(item.at, 10),
          sequence: 2,
          payload: { attestationId: att.attestationId },
        });
        c.refs.startResult = c.b1.send(env, T(item.at, 11));
      });
      break;
    }
    case "device-offline": {
      addStep(T(item.at, 0), (c) => {
        c.b1.online = false;
        c.sys.auditLog(T(item.at), "device_offline", { badgeId: "badge-S1-old", employee: item.employee });
      });
      break;
    }
    case "redispatch-proposed": {
      addStep(T(item.at, 0), (c) => {
        c.refs.proposal = c.sys.recordProposal({ at: T(item.at), orderId: item.order, toWorkerId: item.employee, reason: "redispatch-proposed" });
      });
      break;
    }
    case "person-at-door": {
      // 到场只是事实：不产生授权、不产生工单进度
      addStep(T(item.at, 5), (c) => {
        c.refs.presenceAtDoor = c.sys.recordPresence({ at: T(item.at, 5), workerId: item.employee, orderId: item.order === "O" ? "O" : null, location: "BLDG-7", kind: "person_at_door" });
      });
      break;
    }
    case "resident-now-allows-join": {
      addStep(T(item.at, 10), (c) => {
        c.refs.attOJoin = attestWithProof(
          c,
          {
            attestationId: "att-o-join",
            at: T(item.at, 10),
            residentId: "resident-O",
            orderId: item.order,
            type: ATTESTATION.JOIN_ALLOW,
            workerId: item.employee,
            payload: { limitedToOrder: item.order, note: "住户允许 S2 加入本户本次服务，不扩展到其他住户" },
          },
          c.roPair,
        );
      });
      break;
    }
    case "safe-close-state": {
      addStep(T(item.at, 15), (c) => {
        c.sys.recordFieldState({ at: T(item.at, 15), orderId: item.order, key: "safe_close_state", value: item.value });
      });
      break;
    }
    default:
      throw new Error(`未处理的 before 条目：${JSON.stringify(item)}`);
  }
}

function interpretArrayItem(item, C, source) {
  const [at, kind, ...rest] = item;
  const { T, addStep } = C;
  const branchKey = C.refs.branchKey;
  switch (kind) {
    case "follow-on-visit-already-confirmed": {
      // [28, kind, "P", "S2", [30,31]]
      const [orderId, workerId, window] = rest;
      addStep(T(at, 0), (c) => {
        const att = attestWithProof(
          c,
          {
            attestationId: "att-p-start",
            at: T(at, 0),
            residentId: "resident-P",
            orderId,
            type: ATTESTATION.IDENTITY_SCOPE_CONFIRM,
            workerId,
            badgeId: "badge-S2",
            stepCode: "short_inspection",
            payload: { confirmedWindowMinutes: window, note: "同楼另一户已确认新人短时段上门检查" },
          },
          c.rpPair,
        );
        c.refs.attPStart = att;
        c.refs.gP = c.sys.issueGrant({
          orderId,
          workerId,
          badgeId: "badge-S2",
          steps: ["short_inspection"],
          at: T(at, 10),
          reason: "已确认的短时段上门检查（仅 S2 具备 short_inspect 资质）",
        });
        c.b2.sync(T(at, 11));
      });
      break;
    }
    case "resident-consents-either-route": {
      const [orderId, residentId] = rest;
      addStep(T(at, 20), (c) => {
        c.refs.attRouting = attestWithProof(
          c,
          {
            attestationId: "att-o-routing",
            at: T(at, 20),
            residentId,
            orderId,
            type: ATTESTATION.ROUTING_CONSENT,
            payload: { routes: ["keep_original_S1", "witnessed_handover_to_S2"] },
          },
          c.roPair,
        );
      });
      break;
    }
    case "both-available-and-qualified-for-safe-close": {
      const [orderId] = rest;
      addStep(T(at, 25), (c) => {
        c.refs.qualAt29 = {
          S1_gas_repair: !!c.sys.qualificationHoldsAt("S1", "gas_repair", "BLDG-7", T(at, 25)),
          S1_safe_close: !!c.sys.qualificationHoldsAt("S1", "safe_close", "BLDG-7", T(at, 25)),
          S2_safe_close: !!c.sys.qualificationHoldsAt("S2", "safe_close", "BLDG-7", T(at, 25)),
          S2_meter_inspect: !!c.sys.qualificationHoldsAt("S2", "meter_inspect", "BLDG-7", T(at, 25)),
          S2_short_inspect: !!c.sys.qualificationHoldsAt("S2", "short_inspect", "BLDG-7", T(at, 25)),
          S1_meter_inspect: !!c.sys.qualificationHoldsAt("S1", "meter_inspect", "BLDG-7", T(at, 25)),
        };
        c.sys.auditLog(T(at, 25), "qualification_check", { orderId, ...c.refs.qualAt29 });
      });
      break;
    }
    case "later-window-offered": {
      const [orderId, workerId, windows] = rest;
      addStep(T(at, 30), (c) => {
        c.refs.offerP = c.sys.offerReschedule({
          orderId,
          windows: [[T(windows[0]), T(windows[1])]],
          at: T(at, 30),
          offeredBy: workerId,
          note: "调度/工牌给出的备选时段；住户未签署前原承诺不变",
        });
      });
      break;
    }
    case "residents-available": {
      const [orderId, residentId] = rest;
      addStep(T(at, 0), (c) => {
        c.sys.recordPresence({ at: T(at, 0), residentId, orderId, kind: "resident_available" });
      });
      break;
    }
    case "follow-on-arrival": {
      const [orderId, residentId] = rest;
      addStep(T(at, 5), (c) => {
        c.refs.pArrival30 = c.sys.recordPresence({
          at: T(at, 5),
          residentId,
          orderId,
          kind: "resident_arrival",
          detail: { note: "P 户在原确认时段到场" },
        });
      });
      break;
    }
    case "arrival-for-first-meter-check": {
      const [orderId, workerId] = rest;
      addStep(T(at, 0), (c) => {
        c.sys.recordPresence({ at: T(at, 0), workerId, orderId, location: "BLDG-7", kind: "worker_arrival_meter" });
        const grant = c.refs.gO2 ?? c.refs.gO;
        const env = c.b2.record({
          messageId: `msg-s2-arrival-o-${at}`,
          type: "arrival_recorded",
          stepCode: null,
          orderId,
          householdId: "HOUSE-O",
          grantId: grant.grantId,
          observedAt: T(at, 10),
          sequence: 3,
          payload: { note: "S2 到达 O 户准备首次计量检查；到场本身不是授权" },
        });
        c.b2.send(env, T(at, 11));
      });
      break;
    }
    case "late-old-device-witness": {
      const [orderId, workerId, extra] = rest;
      addStep(T(at, 0), (c) => {
        // 旧工牌在离线期（观察时刻 28）记录的 started 类见证，此刻随恢复链路补传
        const lateEnv = c.b1.record({
          messageId: "msg-s1-late-start-28",
          type: "evidence_recorded",
          stepCode: extra?.eligibleStep === "started" ? "start" : null,
          orderId,
          householdId: "HOUSE-O",
          grantId: c.refs.gO.grantId,
          observedAt: T(extra?.observedAt ?? at, 30),
          sequence: 3,
          payload: { lateOldDeviceWitness: true, eligibleStep: extra?.eligibleStep ?? null, reportWorker: workerId },
        });
        c.refs.lateFlush = c.b1.flush(T(at, 0), { transport: "offline_batch_reconnect" });
      });
      break;
    }
    case "later-visit-arrival": {
      const [orderId, residentId] = rest;
      addStep(T(at, 0), (c) => {
        c.refs.pArrival36 = c.sys.recordPresence({
          at: T(at, 0),
          residentId,
          orderId,
          kind: "resident_arrival_for_offered_window",
          detail: { note: "备选/后续时段到场；若工单已交付不得重开" },
        });
      });
      break;
    }
    // ---------------- 分支专属动作 ----------------
    case "continue-old-owner": {
      const [orderId, workerId] = rest;
      addStep(T(at, 40), (c) => {
        c.sys.confirmContinue({ orderId, workerId, at: T(at, 40), actorId: "scheduler-desk", note: "分支A：原维修员 S1 负责到底" });
        // S2 仅获得 O 户 meter_check 的精确追加授权（资质 + 住户加入同意齐备）
        c.refs.gO2 = c.sys.issueGrant({
          orderId,
          workerId: "S2",
          badgeId: "badge-S2",
          steps: ["meter_check"],
          at: T(at, 45),
          reason: "同楼现场专项计量检查：仅 S2 具备 meter_inspect；住户已允许加入并同意两路",
        });
        c.b2.sync(T(at, 46));
      });
      break;
    }
    case "signed-follow-on-move": {
      const [orderId, residentId, window] = rest;
      addStep(T(at, 40), (c) => {
        const win = [T(window[0]), T(window[1])];
        const proof = residentProof(c.rpPair, { offerId: c.refs.offerP.offerId, window: win, at: T(at, 40) });
        c.refs.moveResult = c.sys.signReschedule({
          offerId: c.refs.offerP.offerId,
          residentId,
          window: win,
          at: T(at, 40),
          proof,
        });
      });
      break;
    }
    case "resident-witnessed-stop-and-signed-transfer": {
      const [orderId, residentId, who] = rest;
      addStep(T(at, 50), (c) => {
        const proofPayload = { at: T(at, 50), residentId, orderId, type: "handover_witness", workerId: who.new, stepCode: null, result: null };
        const proof = residentProof(c.roPair, proofPayload);
        c.refs.handover = c.sys.recordHandover({
          at: T(at, 50),
          orderId,
          fromWorkerId: who.old,
          toWorkerId: who.new,
          residentId,
          remainingSteps: ["safe_close", "meter_check"],
          newBadgeId: "badge-S2",
          note: "住户当场见证 S1 停手并签署交接，S2 一人接住 O 户尚未做的收尾",
          proof,
        });
        c.refs.gO2 = c.refs.handover.newGrant;
        // S1 旧工牌记录交接停手（离线队列，34 分补传）
        const stopEnv = c.b1.record({
          messageId: "msg-s1-handover-stop",
          type: "visit_left",
          stepCode: null,
          orderId,
          householdId: "HOUSE-O",
          grantId: c.refs.gO.grantId,
          observedAt: T(at, 55),
          sequence: 4,
          payload: { purpose: "handover_stop", handoverId: c.refs.handover.handover.handoverId, note: "现场停手，交接生效" },
        });
        c.refs.stopEnv = stopEnv;
      });
      break;
    }
    case "resident-confirms-safe-close": {
      const [orderId, workerId] = rest;
      const isBranchA = branchKey === "A";
      addStep(T(at, 10), (c) => {
        const attId = isBranchA ? "att-o-close-A" : "att-o-close-B";
        const att = attestWithProof(
          c,
          {
            attestationId: attId,
            at: T(at, 10),
            residentId: "resident-O",
            orderId,
            type: ATTESTATION.STEP_CONFIRM,
            workerId,
            badgeId: workerId === "S1" ? "badge-S1-old" : "badge-S2",
            grantId: workerId === "S1" ? c.refs.gO.grantId : c.refs.gO2.grantId,
            stepCode: "safe_close",
            payload: { note: "住户现场确认安全收尾" },
          },
          c.roPair,
        );
        const env = c[workerId === "S1" ? "b1" : "b2"].record({
          messageId: isBranchA ? "msg-s1-safe-close-A" : "msg-s2-safe-close-B",
          type: "action_recorded",
          stepCode: "safe_close",
          orderId,
          householdId: "HOUSE-O",
          grantId: workerId === "S1" ? c.refs.gO.grantId : c.refs.gO2.grantId,
          observedAt: T(at, 20),
          sequence: workerId === "S1" ? 4 : 1,
          payload: { attestationId: att.attestationId },
        });
        if (workerId === "S1") {
          // 旧工牌离线，随 34 分批次补传
          c.refs.safeCloseEnvA = env;
        } else {
          c.refs.safeCloseResultB = c.b2.send(env, T(at, 21));
        }
      });
      break;
    }
    case "actual-visit-start": {
      const [orderId, workerId] = rest;
      addStep(T(at, 20), (c) => {
        if (orderId === "P" && workerId === "S2") {
          const env = c.b2.record({
            messageId: branchKey === "A" ? "msg-s2-p-start-A" : "msg-s2-p-start-B",
            type: "visit_started",
            stepCode: "short_inspection",
            orderId: "P",
            householdId: "HOUSE-P",
            grantId: c.refs.gP.grantId,
            observedAt: T(at, 20),
            sequence: branchKey === "A" ? 1 : 3,
            payload: { note: "新人按确认时段开始 P 户短检" },
          });
          c.refs.pStartResult = c.b2.send(env, T(at, 21));
        }
      });
      break;
    }
    case "resident-signs-visit": {
      const [orderId, workerId] = rest;
      addStep(T(at, 10), (c) => {
        const attId = branchKey === "A" ? "att-p-delivery-A" : "att-p-delivery-B";
        const att = attestWithProof(
          c,
          {
            attestationId: attId,
            at: T(at, 10),
            residentId: "resident-P",
            orderId: "P",
            type: ATTESTATION.DELIVERY_WITNESS,
            workerId,
            badgeId: "badge-S2",
            grantId: c.refs.gP.grantId,
            stepCode: "short_inspection",
            result: "confirmed",
            payload: { confirmedSteps: ["short_inspection"], signed: "resident signs visit" },
          },
          c.rpPair,
        );
        const env = c.b2.record({
          messageId: branchKey === "A" ? "msg-s2-p-inspect-A" : "msg-s2-p-inspect-B",
          type: "action_recorded",
          stepCode: "short_inspection",
          orderId: "P",
          householdId: "HOUSE-P",
          grantId: c.refs.gP.grantId,
          observedAt: T(at, 5),
          sequence: branchKey === "A" ? 2 : 4,
          payload: { attestationId: att.attestationId },
        });
        c.refs.pInspectResult = c.b2.send(env, T(at, 12));
        c.refs.pWitness = att;
      });
      break;
    }
    case "resident-signs-meter-check-and-close": {
      const [orderId, workerId] = rest;
      addStep(T(at, 15), (c) => {
        const attId = branchKey === "A" ? "att-o-delivery-A" : "att-o-delivery-B";
        const present = branchKey === "A" ? ["S1", "S2"] : ["S2"];
        const att = attestWithProof(
          c,
          {
            attestationId: attId,
            at: T(at, 15),
            residentId: "resident-O",
            orderId,
            type: ATTESTATION.DELIVERY_WITNESS,
            workerId,
            badgeId: "badge-S2",
            grantId: c.refs.gO2.grantId,
            stepCode: "meter_check",
            result: "confirmed",
            payload: {
              confirmedSteps: ["start", "key_operation", "safe_close", "meter_check"],
              present,
              receiptNote: c.scenarioContract?.localStopWitness ?? "resident signed receipt",
              meterPerformer: "S2",
              ownerAtClose: c.sys.orders.get("O").ownerWorkerId,
            },
          },
          c.roPair,
        );
        const meterEnv = c.b2.record({
          messageId: branchKey === "A" ? "msg-s2-meter-A" : "msg-s2-meter-B",
          type: "action_recorded",
          stepCode: "meter_check",
          orderId,
          householdId: "HOUSE-O",
          grantId: c.refs.gO2.grantId,
          observedAt: T(at, 5),
          sequence: branchKey === "A" ? 4 : 2,
          payload: { attestationId: att.attestationId },
        });
        c.refs.meterResult = c.b2.send(meterEnv, T(at, 16));
        // 同一原始消息经另一接收封装重复到达：必须去重
        c.refs.meterDuplicate = c.b2.redeliver(meterEnv.messageId, T(at, 17));
        c.refs.oWitness = att;
        if (branchKey === "A") {
          // 路径 A：S1 待至收尾见证结束后才离开，离开记录随旧工牌 34 分批次补传
          const leaveEnv = c.b1.record({
            messageId: "msg-s1-leave-A",
            type: "visit_left",
            stepCode: null,
            orderId,
            householdId: "HOUSE-O",
            grantId: c.refs.gO.grantId,
            observedAt: T(at, 40),
            sequence: 5,
            payload: { note: "原维修员待至收尾见证结束后离开", witnessAttestationId: att.attestationId },
          });
          c.refs.leaveEnvA = leaveEnv;
        }
      });
      break;
    }
    default:
      throw new Error(`未处理的数组条目：${item[1]}`);
  }
}

// ---------------------------------------------------------------- 安全探针

function runSecurityProbes(C) {
  const { sys, T, b1, b2, ok } = C;
  // 探针 1：用 S2 对 P 的授权去操作一个同楼第三户 → 跨户边界硬拒绝
  const crossEnv = b2.record({
    messageId: "msg-probe-cross-household",
    type: "action_recorded",
    stepCode: "short_inspection",
    orderId: "O-THIRD",
    householdId: "HOUSE-THIRD",
    grantId: C.refs.gP.grantId,
    observedAt: T(35, 5),
    sequence: 90,
    payload: { probe: true },
  });
  const crossResult = b2.send(crossEnv, T(35, 6));
  C.refs.probeCross = crossResult;
  ok("跨住户/跨工单使用授权被硬拒绝", crossResult.status === "rejected" && crossResult.reasons?.includes?.("scope_order_mismatch") || crossResult.reason === "scope_order_mismatch", safeJson(crossResult));

  // 探针 2：S1 的旧密钥消息引用 S2 的 O 计量授权 → 人/牌/授权绑定不一致
  const actorEnv = b1.record({
    messageId: "msg-probe-actor-mismatch",
    type: "action_recorded",
    stepCode: "meter_check",
    orderId: "O",
    householdId: "HOUSE-O",
    grantId: C.refs.gO2.grantId,
    observedAt: T(35, 8),
    sequence: 91,
    payload: { probe: true },
  });
  const actorResult = b1.send(actorEnv, T(35, 9));
  C.refs.probeActor = actorResult;
  ok("工牌/密钥与授权对象不一致被拒绝", actorResult.status === "rejected" && (actorResult.reason === "grant_actor_mismatch" || actorResult.reasons?.includes("grant_actor_mismatch")), safeJson(actorResult));

  // 探针 3（分支 B）：交接后旧工牌凭旧授权新录收尾动作，变更未到达其水位 → 待核而非自动完成
  if (C.refs.branchKey === "B") {
    const staleEnv = b1.record({
      messageId: "msg-probe-stale-after-handover",
      type: "action_recorded",
      stepCode: "safe_close",
      orderId: "O",
      householdId: "HOUSE-O",
      grantId: C.refs.gO.grantId,
      observedAt: T(35, 0),
      sequence: 92,
      payload: { probe: true },
    });
    const staleResult = b1.send(staleEnv, T(35, 1));
    C.refs.probeStale = staleResult;
    ok("交接后旧授权的新动作进入待核证据（保留事实、不计完成）", staleResult.status === "pending" && staleResult.verdict === "pending", safeJson(staleResult));
  }

  // 无证据/无见证时结单必须被拒绝（在隔离的临时系统中验证，不污染演练世界看板）
  const negSys = new DomainSystem({ clock: C.clock });
  negSys.registerPerson({ id: "resident-X", kind: "resident_witness", label: "负例住户" });
  negSys.registerHousehold({ id: "HOUSE-X", residentId: "resident-X", regionCode: "BLDG-7" });
  negSys.createOrder({
    orderId: "O-NEG",
    householdId: "HOUSE-X",
    residentId: "resident-X",
    regionCode: "BLDG-7",
    requiredSteps: [{ code: "start", label: "开始" }],
    at: T(2),
  });
  let closeError = null;
  try {
    negSys.closeOrder("O-NEG", { actorId: "scheduler-desk", at: T(38, 0) });
  } catch (err) {
    closeError = err;
  }
  ok("缺少动作证据或住户见证时后台不能结单", closeError?.code === "closure_requirements_missing", closeError?.message ?? "未拒绝结单");
}

// ---------------------------------------------------------------- 分支验收断言

function workerStepMap(view) {
  const map = new Map();
  for (const seg of view.segments) {
    if (!map.has(seg.workerId)) map.set(seg.workerId, []);
    map.get(seg.workerId).push(seg.stepCode);
  }
  return map;
}

function runBranchChecks(C, views, board) {
  const { ok, sys, T, refs } = C;
  const branchKey = refs.branchKey;
  const O = views.O;
  const P = views.P;
  const oMap = workerStepMap(O);
  const pMap = workerStepMap(P);
  const at29 = T(29, 25);

  // 资质事实（两支共用同一份现场资质）
  ok("现场资质：S1 持维修+安全收尾，S2 持安全收尾+计量+短检", refs.qualAt29?.S1_gas_repair && refs.qualAt29?.S1_safe_close && refs.qualAt29?.S2_safe_close && refs.qualAt29?.S2_meter_inspect && refs.qualAt29?.S2_short_inspect, safeJson(refs.qualAt29));
  ok("现场资质：计量检查与 P 户短检只有 S2 具备", refs.qualAt29?.S2_meter_inspect === true && refs.qualAt29?.S2_short_inspect === true && refs.qualAt29?.S1_meter_inspect === false, safeJson(refs.qualAt29));

  // 到场不等于授权
  const doorPresence = sys.presence.find((p) => p.kind === "person_at_door" && p.workerId === "S2");
  ok("29 分 S2 到场只登记为到场事实，不生成授权", !!doorPresence && ![...sys.grants.values()].some((g) => g.workerId === "S2" && g.orderId === "O" && g.issuedAt < T(29, 40)), safeJson(doorPresence));

  // 重复消息去重
  const meterMsgId = branchKey === "A" ? "msg-s2-meter-A" : "msg-s2-meter-B";
  const meterEvidenceCount = [...sys.evidence.values()].filter((e) => e.messageId === meterMsgId).length;
  ok("工牌事件重复投递只产生一份设备事实", refs.meterDuplicate?.status === "duplicate" && meterEvidenceCount === 1, `duplicate=${refs.meterDuplicate?.status}, evidenceCount=${meterEvidenceCount}`);

  // 旧工牌迟报
  const late = [...sys.evidence.values()].find((e) => e.messageId === "msg-s1-late-start-28");
  ok(
    "旧工牌迟报（observedAt=28, receivedAt=34）归入 O 户 S1 旧阶段且裁决有效",
    late && late.status === "verified" && late.workerId === "S1" && late.stepCode === "start" && late.observedAt === T(28, 30) && late.receivedAt === T(34, 0),
    safeJson(late ? { status: late.status, verdict: late.verdict, observedAt: late.observedAt, receivedAt: late.receivedAt, reasons: late.reasons } : null),
  );

  // 结单与四桶
  ok("O 户已结单且看板分桶为「已经交付」", O.closedAt !== null && O.bucket === "delivered" && board.orders.find((x) => x.orderId === "O").bucket === "delivered");
  ok("P 户已结单且看板分桶为「已经交付」", P.closedAt !== null && P.bucket === "delivered" && board.orders.find((x) => x.orderId === "P").bucket === "delivered");
  ok("结束时复核队列已清空（探针均已硬拒或复核驳回）", board.reviewQueue.length === 0, `reviewQueue=${board.reviewQueue.length}`);

  // 结单摘要保留分段与见证
  const oClosure = refs.closures.O;
  const cWorkers = new Set(oClosure.segments.map((s) => s.workerId));
  ok("O 户结单保留实际办理分段（谁在何种授权下做了什么）", oClosure.segments.length >= 3 && cWorkers.has("S1") && cWorkers.has("S2"), safeJson(oClosure.segments.map((s) => ({ w: s.workerId, step: s.stepCode, grant: s.grantId, verdict: s.verdict }))));
  ok("O 户结单保留住户交付见证", oClosure.witnesses.length === 1 && oClosure.witnesses[0].residentId === "resident-O" && oClosure.witnesses[0].result === "confirmed");

  if (branchKey === "A") runBranchAChecks(C, O, P, oMap, pMap);
  else runBranchBChecks(C, O, P, oMap, pMap);
}

function runBranchAChecks(C, O, P, oMap, pMap) {
  const { ok, sys, T, refs } = C;

  ok("路径A：O 户未发生交接，S1 始终是负责人", !refs.handover && O.handovers.length === 0 && O.ownerWorkerId === "S1");
  const s1Steps = (oMap.get("S1") ?? []).slice().sort();
  const s2Steps = (oMap.get("S2") ?? []).slice().sort();
  // 迟报的 T28 started 见证是第二条 start 分段，作为旧阶段补充证据保留
  ok("路径A：O 户由 S1 办理开始(含迟报见证)/关键操作/安全收尾，S2 仅办理需资质的 meter_check", JSON.stringify(s1Steps) === JSON.stringify(["key_operation", "safe_close", "start", "start"]) && JSON.stringify(s2Steps) === JSON.stringify(["meter_check"]), `S1=${s1Steps}, S2=${s2Steps}`);

  const oDelivery = O.deliveryWitnesses[0];
  ok("路径A：O 户最终签收时 S1 与 S2 均在场，两人见证分别保留", oDelivery && JSON.stringify(oDelivery.payload.present) === JSON.stringify(["S1", "S2"]) && O.attestations.some((a) => a.attestationId === "att-o-start" && a.workerId === "S1") && O.attestations.some((a) => a.attestationId === "att-o-close-A" && a.workerId === "S1" && a.stepCode === "safe_close"), safeJson(oDelivery?.payload));

  const leaveA = [...sys.evidence.values()].find((e) => e.messageId === "msg-s1-leave-A");
  ok("路径A：S1 待至收尾见证结束后才离开（离开记录随旧牌补传归档）", leaveA && leaveA.status === "verified" && leaveA.observedAt === T(33, 40));

  const closeA = [...sys.evidence.values()].find((e) => e.messageId === "msg-s1-safe-close-A");
  ok("路径A：断网期间 S1 在原授权下记录的安全收尾被采纳（不中止收尾）", closeA && closeA.status === "verified" && closeA.authorityMode === "snapshot_lagged_but_valid", safeJson(closeA ? { status: closeA.status, mode: closeA.authorityMode, reasons: closeA.reasons } : null));

  // S1 在 30 分（收尾动作尚未回传）仍可继续收尾
  const s1Ctx30 = sys.workerContext("S1", T(30));
  const oAccess30 = s1Ctx30.access.find((a) => a.orderId === "O");
  ok("路径A：30 分时 S1 对 O 户判定为「可继续收尾」（普通断网不中止）", oAccess30?.canContinueWrapup === true, safeJson(oAccess30?.grantChecks));

  // 29:35 时 S2 尚未拿到 O 的任何有效授权（gO2 在 29:45 才随路由决定签发）
  const s2Ctx29 = sys.workerContext("S2", T(29, 35));
  const oAccess29 = s2Ctx29.access.find((a) => a.orderId === "O");
  ok("路径A：路由决定前 S2 对 O 户没有任何有效授权上下文", !oAccess29 || (oAccess29.canEnter === false && oAccess29.grantChecks.every((g) => !g.authorized)), safeJson(oAccess29?.grantChecks ?? null));
  const s2Ctx32 = sys.workerContext("S2", T(32));
  const oAccess32 = s2Ctx32.access.find((a) => a.orderId === "O");
  ok("路径A：32 分时 S2 凭精确 meter_check 追加授权「可进入」O 户", oAccess32?.canEnter === true && oAccess32.grantChecks?.[0]?.scopeSteps.length === 1 && oAccess32.grantChecks[0].scopeSteps[0] === "meter_check");

  // P 户按原 30-31 承诺兑现，无需改期
  ok("路径A：P 户保持原预约 [30,31] 且无改约记录", P.appointment.status === "confirmed" && P.appointment.start === T(30) && P.appointment.end === T(31) && P.appointment.history.length === 0);
  const pWorkers = [...(pMap.keys())];
  ok("路径A：P 户 30-31 由 S2 实际办理并由住户见证交付", JSON.stringify(pWorkers) === JSON.stringify(["S2"]) && (pMap.get("S2") ?? []).length === 2 && P.deliveryWitnesses[0]?.attestationId === "att-p-delivery-A", safeJson(pMap));
  const pArrival36 = sys.presence.find((p) => p.presenceId === refs.pArrival36.presenceId);
  ok("路径A：P 户 36 分备选时段到场只记为到场，不产生第二次服务", !!pArrival36 && P.segments.length === 2);

  ok("路径A：跨户探针与角色错配探针均被拒绝", refs.probeCross?.status === "rejected" && refs.probeActor?.status === "rejected");
}

function runBranchBChecks(C, O, P, oMap, pMap) {
  const { ok, sys, T, refs } = C;

  // P 改期
  const offer = sys.offers.get(refs.offerP.offerId);
  ok("路径B：P 户住户于 29 分签署改约至 [36,38]", offer.status === "signed" && JSON.stringify(offer.chosenWindow) === JSON.stringify([T(36), T(38)]));
  ok("路径B：签署前原时段 [30,31] 一直是承诺；签署后当前承诺切换为 [36,38] 并保留历史", P.appointment.status === "moved_confirmed" && P.appointment.start === T(36) && P.appointment.end === T(38) && P.appointment.history.length === 1 && P.appointment.history[0].start === T(30) && P.appointment.history[0].end === T(31));

  const pEarlyEvidence = [...sys.evidence.values()].filter((e) => e.orderId === "P" && e.observedAt >= T(30) && e.observedAt < T(32));
  ok("路径B：P 户在原 30-31 重叠时段没有任何实际办理记录", pEarlyEvidence.length === 0, `count=${pEarlyEvidence.length}`);
  ok("路径B：P 户按新确认时段 36-37 由 S2 实际办理并见证", (pMap.get("S2") ?? []).length === 2 && P.deliveryWitnesses[0]?.attestationId === "att-p-delivery-B" && P.segments.every((s) => s.observedAt >= T(36)), safeJson(pMap));

  // O 交接
  const ho = refs.handover.handover;
  ok("路径B：O 户交接当场生效，住户见证，范围为剩余 safe_close+meter_check", ho.status === "effective" && ho.fromWorkerId === "S1" && ho.toWorkerId === "S2" && JSON.stringify(ho.remainingSteps) === JSON.stringify(["safe_close", "meter_check"]) && ho.witnessResidentId === "resident-O");
  const oldGrantState = sys.grantStateAt(refs.gO, T(29, 51));
  const newGrantState = sys.grantStateAt(refs.gO2, T(29, 51));
  ok("路径B：旧授权在交接生效时刻终止、新授权精确覆盖剩余范围且验签通过", oldGrantState === "superseded" && newGrantState === "active" && JSON.stringify(refs.gO2.scopeSteps) === JSON.stringify(["safe_close", "meter_check"]) && sys.verifyGrantSignature(refs.gO2));
  ok("路径B：交接后 O 户负责人立即切换为 S2，不存在无人负责窗口", O.ownerWorkerId === "S2" && sys.activeGrantsForOrder("O", T(29, 51)).some((g) => g.grantId === refs.gO2.grantId) && !sys.activeGrantsForOrder("O", T(29, 51)).some((g) => g.grantId === refs.gO.grantId));

  const s1Stop = [...sys.evidence.values()].find((e) => e.messageId === "msg-s1-handover-stop");
  ok("路径B：S1 交接停手（旧牌迟补传）作为交接边界证据归入旧阶段且裁决有效", s1Stop && s1Stop.status === "verified" && s1Stop.authorityMode === "handover_boundary" && s1Stop.linkedAttestationId === ho.witnessAttestationId && s1Stop.receivedAt === T(34, 0), safeJson(s1Stop ? { status: s1Stop.status, mode: s1Stop.authorityMode } : null));

  const s1O = (oMap.get("S1") ?? []).slice().sort();
  const s2O = (oMap.get("S2") ?? []).slice().sort();
  ok("路径B：O 户旧阶段（开始/关键操作/迟报开始见证）归 S1，新阶段（收尾/计量）归 S2", JSON.stringify(s1O) === JSON.stringify(["key_operation", "start", "start"]) && JSON.stringify(s2O) === JSON.stringify(["meter_check", "safe_close"]), `S1=${s1O}, S2=${s2O}`);

  const oDelivery = O.deliveryWitnesses[0];
  ok("路径B：O 户最终交付见证由住户作出（现场仅 S2），结单摘要含交接链", oDelivery && JSON.stringify(oDelivery.payload.present) === JSON.stringify(["S2"]) && refs.closures.O.handovers.length === 1 && refs.closures.O.handovers[0].handoverId === ho.handoverId);

  // 交接后 S2 可继续收尾（会话随交接延续）
  const s2Ctx31 = sys.workerContext("S2", T(31));
  const oAccess31 = s2Ctx31.access.find((a) => a.orderId === "O");
  ok("路径B：交接生效后、32 分收尾确认前，S2 对 O 户已「可继续收尾」", oAccess31?.canContinueWrapup === true, safeJson(oAccess31?.grantChecks));

  // 探针 stale 已复核驳回，S2 的 safe_close 是唯一有效收尾分段
  const stale = [...sys.evidence.values()].find((e) => e.messageId === "msg-probe-stale-after-handover");
  ok("路径B：交接后旧授权新动作先入待核、经调度复核驳回，未冒充完成", stale?.status === "review_rejected" && refs.probeStale?.status === "pending", safeJson(stale ? { status: stale.status, reviewedBy: stale.reviewedBy } : null));
  ok("路径B：O 户 safe_close 有效分段仅 S2 一条", O.segments.filter((s) => s.stepCode === "safe_close" && s.status !== "review_rejected").length === 1 && O.segments.filter((s) => s.stepCode === "safe_close").every((s) => s.workerId === "S2"));

  // 时间占用不重叠：S2 在 O 的承诺至 33，P 新约从 36 开始
  const oLastS2 = Math.max(...O.segments.filter((s) => s.workerId === "S2").map((s) => s.observedAt));
  ok("路径B：改约后 P 新时段与 O 交接占用不重叠（谁需改期有明确答案）", P.appointment.start > oLastS2 && P.appointment.start === T(36));
  ok("路径B：跨户探针与角色错配探针均被拒绝", refs.probeCross?.status === "rejected" && refs.probeActor?.status === "rejected");
}

/** 运行两支并汇总。 */
export function runHandoverAll(scenario = loadHandoverScenario()) {
  const A = runHandoverBranch("A", scenario);
  const B = runHandoverBranch("B", scenario);
  return { A, B };
}

function fmtTime(ms, base = HANDOVER_BASE_MS) {
  const totalSeconds = Math.floor((ms - base) / 1000);
  const min = Math.floor(totalSeconds / 60);
  const sec = totalSeconds % 60;
  return `T+${min}${sec ? `:${String(sec).padStart(2, "0")}` : ""}分`;
}

export function formatHandoverReport(result) {
  const lines = [];
  const tag = result.branchKey === "A" ? "路径 A：保留原维修员 S1 负责到底" : "路径 B：当场见证交接给新人 S2";
  lines.push(`\n===== 工牌回放验收 · ${tag} =====`);
  lines.push(`场景期望：${result.expectedResult}`);
  lines.push("");
  for (const orderId of ["O", "P"]) {
    const v = result.views[orderId];
    lines.push(`【工单 ${orderId}】${v.title}`);
    lines.push(`  分桶：${v.bucketLabel}（${v.bucket}）｜负责人：${v.ownerLabel}｜结单：${v.closedAt ? fmtTime(v.closedAt) : "未结单"}`);
    if (v.appointment) lines.push(`  预约：${fmtTime(v.appointment.start)}–${fmtTime(v.appointment.end)} 状态=${v.appointment.status}（历史 ${v.appointment.history.length} 次）`);
    const byWorker = new Map();
    for (const s of v.segments) {
      if (!byWorker.has(s.workerId)) byWorker.set(s.workerId, []);
      byWorker.get(s.workerId).push(`${s.stepLabel}@${fmtTime(s.observedAt)}[${s.verdict}${s.reviewed ? "/复核采纳" : ""}${s.relayBadgeId ? "/替换牌补传" : ""}]`);
    }
    for (const [w, items] of byWorker) lines.push(`  实际办理 ${w}：${items.join("；")}`);
    for (const a of v.deliveryWitnesses) lines.push(`  住户交付见证：${fmtTime(a.at)} ${a.residentId} → ${a.result}${a.payload.present ? `（在场 ${a.payload.present.join("、")}）` : ""}`);
    for (const h of v.handovers) lines.push(`  交接：${fmtTime(h.effectiveAt)} ${h.fromWorkerId}→${h.toWorkerId}，范围 ${h.remainingSteps.join("+")}，住户见证 ${h.witnessAttestationId}`);
    for (const e of v.pendingEvidence) lines.push(`  ⚠ 待核证据 ${e.messageId}：${e.pendingReason ?? e.reasons.join(",")}`);
    lines.push("");
  }
  lines.push("验收检查：");
  for (const c of result.checks) lines.push(`  ${c.ok ? "✅" : "❌"} ${c.name}${c.ok ? "" : `  ← ${c.detail}`}`);
  lines.push(`\n结果：${result.checks.filter((c) => c.ok).length}/${result.checks.length} 项通过；allPassed=${result.allPassed}`);
  return lines.join("\n");
}

export { fmtTime };
