import { stableStringify, fingerprintOf } from "./canonical.mjs";
import {
  generateEd25519KeyPair,
  signEd25519,
  verifyEd25519,
  publicPem,
  randomId,
} from "./crypto-kit.mjs";
import { Clock } from "./clock.mjs";
import {
  ATTESTATION,
  BUCKET,
  DomainError,
  EVIDENCE_STATUS,
} from "./model.mjs";

/** 工牌消息参与签名的字段（envelopeId 是接收封装，signature 自身除外）。 */
export const ENVELOPE_SIGN_FIELDS = [
  "messageId",
  "deviceId",
  "keyId",
  "deviceEpoch",
  "sequence",
  "observedAt",
  "badgeSnapshotRevision",
  "grantId",
  "type",
  "stepCode",
  "orderId",
  "householdId",
  "payload",
];

export const GRANT_SIGN_FIELDS = [
  "grantId",
  "orderId",
  "householdId",
  "workerId",
  "badgeId",
  "bindingGeneration",
  "keyId",
  "scopeSteps",
  "issuedAt",
  "validFrom",
  "expiresAt",
  "revision",
];

const ACTION_TYPES = new Set(["action_recorded", "evidence_recorded"]);
const ENTRY_STEPS = new Set(["start", "identity_verify"]);

/**
 * DomainSystem —— 协调资格、工单授权、工牌状态与服务见证的唯一领域入口。
 * HTTP 路由与本地回放都调用同一组用例方法，保证两条入口语义一致。
 * 所有时间均为 epoch ms；回放由 DrillClock 提供统一演练时钟。
 */
export class DomainSystem {
  constructor({ clock = new Clock(), serverKeyPair = generateEd25519KeyPair() } = {}) {
    this.clock = clock;
    this.serverKeyPair = serverKeyPair;
    this.serverPublicPem = publicPem(serverKeyPair);

    this.people = new Map(); // actorId -> {id, kind, label}
    this.households = new Map(); // householdId -> {id, residentId, regionCode, address}
    this.qualifications = new Map(); // qualId -> Qualification
    this.badges = new Map(); // badgeId -> Badge
    this.keys = new Map(); // keyId -> {keyId, badgeId, publicKey, status}
    this.residentKeys = new Map(); // residentId -> KeyObject(public)
    this.orders = new Map(); // orderId -> Order
    this.grants = new Map(); // grantId -> Grant
    this.attestations = new Map(); // attestationId -> Attestation
    this.handovers = new Map(); // handoverId -> Handover
    this.offers = new Map(); // offerId -> RescheduleOffer
    this.evidence = new Map(); // evidenceId -> EvidenceItem
    this.messageIndex = new Map(); // messageId -> {fingerprint, evidenceId}
    this.presence = []; // 到场/现场状态事实（不构成授权）
    this.deliveries = []; // 每次接收封装投递
    this.audit = []; // 追加式领域审计流
    this.revision = 0; // 后台状态全局版本（工牌同步水位）
  }

  now(at) {
    return at ?? this.clock.now();
  }

  bump(at, type, ref = null, extra = {}) {
    this.revision += 1;
    const record = { seq: this.audit.length + 1, revision: this.revision, at: this.now(at), type, ref, ...extra };
    this.audit.push(record);
    return this.revision;
  }

  auditLog(at, type, detail = {}) {
    this.audit.push({ seq: this.audit.length + 1, revision: this.revision, at: this.now(at), type, ...detail });
  }

  // ---------------------------------------------------------------- 基础登记

  registerPerson({ id, kind = "worker", label = id }) {
    if (!id) throw new DomainError("bad_request", "缺少人员 id");
    this.people.set(id, { id, kind, label });
    this.bump(null, "person_registered", id, { kind });
    return this.people.get(id);
  }

  registerHousehold({ id, residentId, regionCode, address = "" }) {
    if (!id || !residentId || !regionCode) {
      throw new DomainError("bad_request", "住户登记需要 id/residentId/regionCode");
    }
    if (!this.people.has(residentId)) {
      throw new DomainError("resident_unknown", `住户人员未登记：${residentId}`);
    }
    this.households.set(id, { id, residentId, regionCode, address });
    this.bump(null, "household_registered", id);
    return this.households.get(id);
  }

  /** 资格按 工种 + 区域 + 有效期 生效；status 时间线支持临时失效与恢复。 */
  addQualification({ id, workerId, tradeCode, regionCode, validFrom, validTo, status = "active", at }) {
    if (!this.people.has(workerId)) throw new DomainError("worker_unknown", `人员未登记：${workerId}`);
    if (!tradeCode || !regionCode) throw new DomainError("bad_request", "资格需要工种与区域");
    const qual = {
      id: id || randomId("Q"),
      workerId,
      tradeCode,
      regionCode,
      validFrom,
      validTo,
      status,
      changes: [{ at: this.now(at ?? validFrom), status, reason: "issued" }],
    };
    this.qualifications.set(qual.id, qual);
    this.bump(at, "qualification_added", qual.id, { workerId, tradeCode, regionCode });
    return qual;
  }

  changeQualification(qualId, { status, at, reason = "" }) {
    const qual = this.qualifications.get(qualId);
    if (!qual) throw new DomainError("qualification_unknown", `资格不存在：${qualId}`);
    if (!["active", "suspended", "revoked"].includes(status)) {
      throw new DomainError("bad_request", `未知资格状态：${status}`);
    }
    qual.status = status;
    qual.changes.push({ at: this.now(at), status, reason });
    this.bump(at, "qualification_changed", qualId, { status, reason, workerId: qual.workerId });
    return qual;
  }

  /** 判断某时刻资格是否有效（精确工种 + 区域 + 有效期 + 状态时间线）。 */
  qualificationHoldsAt(workerId, tradeCode, regionCode, t) {
    for (const qual of this.qualifications.values()) {
      if (qual.workerId !== workerId) continue;
      if (qual.tradeCode !== tradeCode || qual.regionCode !== regionCode) continue;
      if (t < qual.validFrom || t > qual.validTo) continue;
      let state = "active";
      for (const change of qual.changes) {
        if (change.at <= t) state = change.status;
      }
      if (state === "active") return qual;
    }
    return null;
  }

  workerQualificationsAt(workerId, t) {
    const out = [];
    for (const qual of this.qualifications.values()) {
      if (qual.workerId !== workerId) continue;
      const holds = this.qualificationHoldsAt(workerId, qual.tradeCode, qual.regionCode, t);
      out.push({
        qualId: qual.id,
        tradeCode: qual.tradeCode,
        regionCode: qual.regionCode,
        validFrom: qual.validFrom,
        validTo: qual.validTo,
        currentStatus: qual.status,
        holdsAt: !!holds,
      });
    }
    return out;
  }

  /** 登记工牌及其设备密钥公钥（私钥由回放/工牌侧持有，服务端只存公钥与密钥状态）。 */
  registerBadge({ badgeId, workerId, epoch = 1, keyId, publicKey, at }) {
    if (!this.people.has(workerId)) throw new DomainError("worker_unknown", `人员未登记：${workerId}`);
    if (this.badges.has(badgeId)) throw new DomainError("badge_exists", `工牌已登记：${badgeId}`);
    const badge = {
      badgeId,
      workerId,
      epoch: Number(epoch),
      keyId,
      status: "bound", // bound | lost | revoked | replaced | retired
      keyStatus: "active", // active | lost | revoked
      boundAt: this.now(at),
      stateChanges: [{ at: this.now(at), keyStatus: "active", status: "bound", reason: "bound" }],
    };
    this.badges.set(badgeId, badge);
    if (publicKey) {
      this.keys.set(keyId, { keyId, badgeId, publicKey, status: "active" });
    }
    this.bump(at, "badge_registered", badgeId, { workerId, epoch, keyId });
    return badge;
  }

  /** 旧工牌失联/密钥状态变更：限制承接新任务，但保留其已签证据可归档。 */
  setBadgeState(badgeId, { keyStatus, status, at, reason = "" }) {
    const badge = this.badges.get(badgeId);
    if (!badge) throw new DomainError("badge_unknown", `工牌不存在：${badgeId}`);
    const nextKey = keyStatus ?? badge.keyStatus;
    const nextBadgeStatus = status ?? (nextKey === "active" ? "bound" : nextKey);
    badge.keyStatus = nextKey;
    badge.status = nextBadgeStatus;
    badge.stateChanges.push({ at: this.now(at), keyStatus: nextKey, status: nextBadgeStatus, reason });
    const key = this.keys.get(badge.keyId);
    if (key) key.status = nextKey;
    this.bump(at, "badge_state_changed", badgeId, { keyStatus: nextKey, status: nextBadgeStatus, reason });
    return badge;
  }

  registerResidentKey(residentId, publicKey) {
    this.residentKeys.set(residentId, publicKey);
  }

  keyStateAt(keyId, t) {
    const key = this.keys.get(keyId);
    if (!key) return "unknown";
    const badge = this.badges.get(key?.badgeId);
    if (!badge) return key.status;
    let state = "active";
    for (const change of badge.stateChanges) {
      if (change.keyStatus && change.at <= t) state = change.keyStatus;
    }
    return state;
  }

  // ---------------------------------------------------------------- 工单

  createOrder({
    orderId,
    householdId,
    residentId,
    regionCode,
    title = orderId,
    requiredSteps = [],
    appointment = null,
    at,
  }) {
    if (this.orders.has(orderId)) throw new DomainError("order_exists", `工单已存在：${orderId}`);
    const household = this.households.get(householdId);
    if (!household) throw new DomainError("household_unknown", `住户未登记：${householdId}`);
    if (residentId && household.residentId !== residentId) {
      throw new DomainError("resident_mismatch", "住户与房屋登记不一致");
    }
    const order = {
      orderId,
      householdId,
      residentId: residentId ?? household.residentId,
      regionCode: regionCode ?? household.regionCode,
      title,
      requiredSteps: requiredSteps.map((s) =>
        typeof s === "string" ? { code: s, label: s, qualTrade: null } : { qualTrade: null, label: s.code, ...s },
      ),
      appointment: appointment
        ? { ...appointment, status: appointment.status ?? "confirmed", history: appointment.history ?? [] }
        : null,
      ownerWorkerId: null,
      assignmentIds: [],
      evidenceIds: [],
      handoverIds: [],
      offerIds: [],
      presenceIds: [],
      createdAt: this.now(at),
      closedAt: null,
      closure: null,
    };
    this.orders.set(orderId, order);
    this.bump(at, "order_created", orderId);
    return order;
  }

  // ---------------------------------------------------------------- 授权能力

  grantSigningPayload(grant) {
    return pickSigned(grant, GRANT_SIGN_FIELDS);
  }

  signGrant(grant) {
    grant.signature = signEd25519(this.serverKeyPair.privateKey, stableStringify(this.grantSigningPayload(grant)));
    return grant;
  }

  verifyGrantSignature(grant) {
    return verifyEd25519(this.serverKeyPair.publicKey, stableStringify(this.grantSigningPayload(grant)), grant.signature);
  }

  /**
   * 派发/追加授权：签发“精确到 工单 + 房屋 + 步骤范围 + 工牌代际 + 密钥”的离线能力。
   * 派单本身不等于可服务：必须通过工种/区域/有效期资质与工牌密钥状态校验。
   */
  issueGrant({
    orderId,
    workerId,
    badgeId,
    steps,
    at,
    ttlMinutes = 24 * 60,
    reason = "dispatch",
    skipQualification = false,
  }) {
    const t = this.now(at);
    const order = this.orders.get(orderId);
    if (!order) throw new DomainError("order_unknown", `工单不存在：${orderId}`);
    const worker = this.people.get(workerId);
    if (!worker || worker.kind !== "worker") throw new DomainError("worker_unknown", `维修员未登记：${workerId}`);
    const badge = this.badges.get(badgeId);
    if (!badge) throw new DomainError("badge_unknown", `工牌不存在：${badgeId}`);
    if (badge.workerId !== workerId) {
      throw new DomainError("badge_worker_mismatch", "工牌绑定的维修员与授权对象不一致", { badgeId, workerId });
    }
    if (badge.keyStatus !== "active" || badge.status === "lost" || badge.status === "revoked") {
      throw new DomainError("badge_unavailable", "工牌密钥状态不可用，不能签发新授权", {
        badgeId,
        keyStatus: badge.keyStatus,
        status: badge.status,
      });
    }
    const stepCodes = order.requiredSteps.map((s) => s.code);
    for (const step of steps) {
      if (!stepCodes.includes(step)) {
        throw new DomainError("step_not_in_order", `步骤 ${step} 不在工单 ${orderId} 的服务范围中`, { step });
      }
    }
    if (!skipQualification) {
      for (const code of steps) {
        const req = order.requiredSteps.find((s) => s.code === code);
        if (req?.qualTrade) {
          const qual = this.qualificationHoldsAt(workerId, req.qualTrade, order.regionCode, t);
          if (!qual) {
            throw new DomainError(
              "qualification_inactive",
              `维修员 ${workerId} 在 ${t} 不具备 ${req.qualTrade} / ${order.regionCode} 的有效资质，不能授权步骤 ${code}`,
              { workerId, tradeCode: req.qualTrade, regionCode: order.regionCode, step: code },
            );
          }
        }
      }
    }

    const grant = {
      grantId: randomId("G"),
      orderId,
      householdId: order.householdId,
      workerId,
      badgeId,
      bindingGeneration: badge.epoch,
      keyId: badge.keyId,
      scopeSteps: [...steps],
      issuedAt: t,
      validFrom: t,
      expiresAt: t + ttlMinutes * 60_000,
      revision: 0, // 签发后用全局 revision 填充
      status: "active",
      reason,
      transitions: [{ at: t, status: "active", reason, revision: null }],
      signature: null,
    };
    grant.revision = this.bump(at, "grant_issued", grant.grantId, {
      orderId,
      workerId,
      badgeId,
      scopeSteps: steps,
      reason,
    });
    grant.transitions[0].revision = grant.revision;
    this.signGrant(grant);
    this.grants.set(grant.grantId, grant);
    order.assignmentIds.push(grant.grantId);
    if (!order.ownerWorkerId) order.ownerWorkerId = workerId;
    this.auditLog(at, "assignment_recorded", { orderId, grantId: grant.grantId, workerId, steps });
    return grant;
  }

  /** 改派：旧授权按后台生效时间置为 superseded，新维修员获得剩余范围的新授权。 */
  reassignOrder({ orderId, toWorkerId, badgeId, steps, at, reason = "reassignment" }) {
    const t = this.now(at);
    const order = this.orders.get(orderId);
    if (!order) throw new DomainError("order_unknown", `工单不存在：${orderId}`);
    const oldGrants = this.activeGrantsForOrder(orderId, t).filter((g) => g.workerId === order.ownerWorkerId);
    const oldGrant = oldGrants[oldGrants.length - 1] ?? this.latestGrantForOrder(orderId);
    if (oldGrant) this.transitionGrant(oldGrant.grantId, "superseded", t, reason);
    order.ownerWorkerId = toWorkerId;
    const newGrant = this.issueGrant({ orderId, workerId: toWorkerId, badgeId, steps, at, reason });
    this.bump(at, "order_reassigned", orderId, { from: oldGrant?.workerId ?? null, to: toWorkerId, reason });
    return { oldGrant: oldGrant ?? null, newGrant };
  }

  /** 调度明确决定原维修员继续负责（例如分支 A）：不替换负责人，原授权保持有效。 */
  confirmContinue({ orderId, workerId, at, actorId = "scheduler-desk", note = "" }) {
    const order = this.orders.get(orderId);
    if (!order) throw new DomainError("order_unknown", `工单不存在：${orderId}`);
    if (order.ownerWorkerId && order.ownerWorkerId !== workerId) {
      throw new DomainError("owner_mismatch", "当前负责人与继续办理人不一致");
    }
    order.ownerWorkerId = workerId;
    this.bump(at, "continue_confirmed", orderId, { workerId, actorId, note });
    return { orderId, ownerWorkerId: workerId };
  }

  transitionGrant(grantId, status, at, reason = "") {
    const grant = this.grants.get(grantId);
    if (!grant) throw new DomainError("grant_unknown", `授权不存在：${grantId}`);
    const t = this.now(at);
    grant.status = status;
    const revision = this.bump(at, "grant_state_changed", grantId, { status, reason });
    grant.transitions.push({ at: t, status, reason, revision });
    return grant;
  }

  grantStateAt(grant, t) {
    if (t < grant.validFrom) return "not_yet_valid";
    if (t > grant.expiresAt) return "expired";
    let state = "active";
    for (const tr of grant.transitions) {
      if (tr.at <= t && tr.status !== "active") state = tr.status;
    }
    return state;
  }

  activeGrantsForOrder(orderId, t = this.clock.now()) {
    return [...this.grants.values()].filter((g) => g.orderId === orderId && this.grantStateAt(g, t) === "active");
  }

  latestGrantForOrder(orderId) {
    const list = [...this.grants.values()].filter((g) => g.orderId === orderId);
    return list.sort((a, b) => a.issuedAt - b.issuedAt)[list.length - 1] ?? null;
  }

  /** 工牌同步：返回该工牌当前持有的全部授权能力与后台水位。 */
  badgeSync(badgeId) {
    const badge = this.badges.get(badgeId);
    if (!badge) throw new DomainError("badge_unknown", `工牌不存在：${badgeId}`);
    const grants = [...this.grants.values()].filter((g) => g.badgeId === badgeId);
    return {
      revision: this.revision,
      serverAt: this.clock.now(),
      badge: { badgeId: badge.badgeId, epoch: badge.epoch, keyStatus: badge.keyStatus, status: badge.status },
      grants,
    };
  }

  // ---------------------------------------------------------------- 预约改期

  offerReschedule({ orderId, windows, at, offeredBy = "scheduler", note = "" }) {
    const order = this.orders.get(orderId);
    if (!order) throw new DomainError("order_unknown", `工单不存在：${orderId}`);
    const offer = {
      offerId: randomId("OFR"),
      orderId,
      windows: windows.map((w) => [...w]),
      status: "offered", // offered | signed | cancelled
      offeredAt: this.now(at),
      offeredBy,
      note,
      signedAt: null,
      chosenWindow: null,
      residentId: order.residentId,
    };
    this.offers.set(offer.offerId, offer);
    order.offerIds.push(offer.offerId);
    this.bump(at, "reschedule_offered", offer.offerId, { orderId, windows });
    return offer;
  }

  /** 住户签署新预约时间；未签署前原时段始终是承诺。 */
  signReschedule({ offerId, residentId, window, at, proof = null }) {
    const offer = this.offers.get(offerId);
    if (!offer) throw new DomainError("offer_unknown", `改期邀约不存在：${offerId}`);
    const order = this.orders.get(offer.orderId);
    if (residentId !== order.residentId) {
      throw new DomainError("resident_mismatch", "只有工单住户可以签署改约");
    }
    const match = offer.windows.some((w) => w[0] === window[0] && w[1] === window[1]);
    if (!match) throw new DomainError("window_not_offered", "所选时间不在邀约窗口内");
    this.verifyResidentProof(residentId, { offerId, window, at }, proof);
    offer.status = "signed";
    offer.signedAt = this.now(at);
    offer.chosenWindow = [...window];
    const previous = order.appointment ? { ...order.appointment } : null;
    if (order.appointment) {
      order.appointment.history.push({
        start: order.appointment.start,
        end: order.appointment.end,
        status: order.appointment.status,
        changedAt: this.now(at),
        reason: "reschedule_signed",
      });
    }
    order.appointment = { start: window[0], end: window[1], status: "moved_confirmed", history: order.appointment?.history ?? [] };
    this.recordAttestation({
      at,
      residentId,
      orderId: order.orderId,
      type: ATTESTATION.RESCHEDULE_SIGN,
      offerId,
      result: "signed",
      payload: { window, previousWindow: previous ? [previous.start, previous.end] : null },
    });
    this.bump(at, "reschedule_signed", offerId, { orderId: order.orderId, window });
    return offer;
  }

  // ---------------------------------------------------------------- 住户见证与同意

  verifyResidentProof(residentId, payload, proof) {
    if (!proof) return false;
    const pub = this.residentKeys.get(residentId);
    if (!pub) throw new DomainError("resident_key_unknown", `住户公钥未登记：${residentId}`);
    const ok = verifyEd25519(pub, stableStringify(payload), proof.signature ?? proof);
    if (!ok) throw new DomainError("proof_invalid", "住户见证签名校验失败");
    return true;
  }

  recordAttestation({
    attestationId,
    at,
    residentId,
    orderId,
    type,
    workerId = null,
    badgeId = null,
    grantId = null,
    stepCode = null,
    result = null,
    payload = {},
    proof = null,
    actorId = null,
  }) {
    const order = this.orders.get(orderId);
    if (!order) throw new DomainError("order_unknown", `工单不存在：${orderId}`);
    if (!this.people.has(residentId) || this.people.get(residentId).kind !== "resident_witness") {
      // 回放中住户角色统一登记为 resident_witness；兼容直接以 resident 开头的合成 id
      if (!residentId.startsWith("resident")) {
        throw new DomainError("resident_unknown", `住户未登记：${residentId}`);
      }
    }
    if (residentId !== order.residentId) {
      throw new DomainError("resident_mismatch", "见证住户与工单房屋住户不一致", { residentId, orderResident: order.residentId });
    }
    if (proof) this.verifyResidentProof(residentId, { at: this.now(at), residentId, orderId, type, workerId, stepCode, result }, proof);

    const att = {
      attestationId: attestationId || randomId("ATT"),
      at: this.now(at),
      residentId,
      orderId,
      type,
      workerId,
      badgeId,
      grantId,
      stepCode,
      result,
      payload,
      proof: proof ?? null,
      actorId,
      status: "active",
      withdrawnAt: null,
    };
    this.attestations.set(att.attestationId, att);

    if (type === ATTESTATION.WITHDRAW) {
      // 撤回对该工单（可限定某维修员）的同意；此前的同意记录标记撤回时间。
      for (const existing of this.attestations.values()) {
        if (existing.orderId !== orderId || existing.status !== "active") continue;
        if (![ATTESTATION.IDENTITY_SCOPE_CONFIRM, ATTESTATION.STEP_CONFIRM, ATTESTATION.JOIN_ALLOW].includes(existing.type)) continue;
        if (workerId && existing.workerId && existing.workerId !== workerId) continue;
        existing.status = "withdrawn";
        existing.withdrawnAt = att.at;
      }
    }
    this.bump(at, "attestation_recorded", att.attestationId, { orderId, type, residentId, workerId, result });
    return att;
  }

  /** 当场见证交接：一条原子用例完成 见证登记 + 旧授权边界终止 + 新授权签发 + 负责人切换。 */
  recordHandover({
    at,
    orderId,
    fromWorkerId,
    toWorkerId,
    residentId,
    remainingSteps,
    newBadgeId,
    note = "",
    proof = null,
  }) {
    const t = this.now(at);
    const order = this.orders.get(orderId);
    if (!order) throw new DomainError("order_unknown", `工单不存在：${orderId}`);
    if (order.residentId !== residentId) throw new DomainError("resident_mismatch", "交接见证必须由本户住户作出");
    if (order.ownerWorkerId && order.ownerWorkerId !== fromWorkerId) {
      throw new DomainError("handover_from_not_owner", "交出方不是当前工单负责人", { owner: order.ownerWorkerId, from: fromWorkerId });
    }
    if (!remainingSteps?.length) throw new DomainError("handover_scope_empty", "交接必须明确尚未完成的步骤范围");

    const attestation = this.recordAttestation({
      at: t,
      residentId,
      orderId,
      type: ATTESTATION.HANDOVER_WITNESS,
      workerId: toWorkerId,
      payload: { fromWorkerId, toWorkerId, remainingSteps, note },
      proof,
    });

    // 旧负责人在该工单上的有效授权于交接生效时刻终止（已完成分段作为证据保留）。
    const oldGrants = this.activeGrantsForOrder(orderId, t).filter((g) => g.workerId === fromWorkerId);
    const oldGrant = oldGrants[oldGrants.length - 1] ?? this.latestGrantForOrder(orderId);
    if (oldGrant) this.transitionGrant(oldGrant.grantId, "superseded", t, "resident_witnessed_handover");

    order.ownerWorkerId = toWorkerId;
    const newGrant = this.issueGrant({
      orderId,
      workerId: toWorkerId,
      badgeId: newBadgeId,
      steps: remainingSteps,
      at: t,
      reason: "witnessed_handover",
    });

    const handover = {
      handoverId: randomId("HO"),
      orderId,
      householdId: order.householdId,
      fromWorkerId,
      toWorkerId,
      remainingSteps: [...remainingSteps],
      witnessResidentId: residentId,
      witnessAttestationId: attestation.attestationId,
      effectiveAt: t,
      status: "effective",
      note,
    };
    this.handovers.set(handover.handoverId, handover);
    order.handoverIds.push(handover.handoverId);
    this.bump(t, "handover_effective", handover.handoverId, { orderId, from: fromWorkerId, to: toWorkerId, remainingSteps });
    return { handover, attestation, oldGrant: oldGrant ?? null, newGrant };
  }

  recordPresence({ at, workerId = null, residentId = null, orderId = null, location = "", kind = "person_at_door", detail = {} }) {
    const rec = { presenceId: randomId("PR"), at: this.now(at), workerId, residentId, orderId, location, kind, detail };
    this.presence.push(rec);
    if (orderId && this.orders.has(orderId)) this.orders.get(orderId).presenceIds.push(rec.presenceId);
    this.auditLog(at, "presence_recorded", rec);
    return rec;
  }

  recordFieldState({ at, orderId, key, value }) {
    const rec = { presenceId: randomId("FS"), at: this.now(at), orderId, key, value, kind: "field_state" };
    this.presence.push(rec);
    this.auditLog(at, "field_state_recorded", rec);
    return rec;
  }

  recordProposal({ at, orderId, toWorkerId, reason }) {
    const rec = { proposalId: randomId("PP"), at: this.now(at), orderId, toWorkerId, reason, status: "proposed" };
    this.presence.push(rec);
    this.auditLog(at, "reassignment_proposed", rec);
    return rec;
  }

  // ---------------------------------------------------------------- 工牌事件接入

  signingPayloadOfEnvelope(env) {
    return pickSigned(env, ENVELOPE_SIGN_FIELDS);
  }

  /**
   * 接入一批工牌消息。每条消息独立裁决；重复 messageId 不产生第二份事实；
   * 同 messageId 不同内容判为冲突待核。
   */
  ingestBatch(envelopes, meta = {}) {
    return envelopes.map((env) => this.ingestEnvelope(env, meta));
  }

  ingestEnvelope(env, meta = {}) {
    const receivedAt = meta.receivedAt ?? env.receivedAt ?? this.clock.now();
    if (!env || typeof env !== "object") throw new DomainError("bad_envelope", "消息封装无效");
    if (!env.messageId || !env.deviceId || !env.signature) {
      throw new DomainError("bad_envelope", "消息缺少 messageId/deviceId/signature");
    }
    this.deliveries.push({
      envelopeId: env.envelopeId ?? null,
      messageId: env.messageId,
      deviceId: env.deviceId,
      receivedAt,
      transport: meta.transport ?? env.transport ?? "network",
      relayBadgeId: meta.relayBadgeId ?? env.payload?.relayedBy ?? null,
    });

    const fingerprint = fingerprintOf(this.signingPayloadOfEnvelope(env));
    const prior = this.messageIndex.get(env.messageId);
    if (prior && prior.fingerprint === fingerprint) {
      return { messageId: env.messageId, status: EVIDENCE_STATUS.DUPLICATE, evidenceId: prior.evidenceId, deduped: true };
    }

    // 密码学验签与设备/密钥存在性
    const key = this.keys.get(env.keyId);
    const badge = this.badges.get(env.deviceId);
    let signatureValid = false;
    if (key && key.publicKey) {
      signatureValid = verifyEd25519(key.publicKey, stableStringify(this.signingPayloadOfEnvelope(env)), env.signature);
    }
    if (!key || !badge) {
      this.auditLog(receivedAt, "event_rejected", { messageId: env.messageId, reason: "unknown_device_or_key" });
      return { messageId: env.messageId, status: "rejected", reason: "unknown_device_or_key" };
    }
    if (!signatureValid) {
      this.auditLog(receivedAt, "event_rejected", { messageId: env.messageId, reason: "bad_signature" });
      return { messageId: env.messageId, status: "rejected", reason: "bad_signature" };
    }

    const conflict = prior && prior.fingerprint !== fingerprint;
    const ev = {
      evidenceId: randomId("EV"),
      messageId: env.messageId,
      envelopeId: env.envelopeId ?? null,
      fingerprint,
      orderId: env.orderId ?? null,
      householdId: env.householdId ?? null,
      workerId: badge.workerId,
      badgeId: env.deviceId,
      keyId: env.keyId,
      deviceEpoch: env.deviceEpoch ?? null,
      sequence: env.sequence ?? null,
      type: env.type,
      stepCode: env.stepCode ?? null,
      grantId: env.grantId ?? null,
      observedAt: env.observedAt ?? receivedAt,
      receivedAt,
      snapshotRevision: env.badgeSnapshotRevision ?? null,
      payload: env.payload ?? {},
      transport: meta.transport ?? env.transport ?? "network",
      relayBadgeId: meta.relayBadgeId ?? env.payload?.relayedBy ?? null,
      signatureValid: true,
      status: EVIDENCE_STATUS.PENDING,
      verdict: null,
      reasons: [],
      reviewedBy: null,
      reviewedAt: null,
      reviewNote: "",
    };
    this.evidence.set(ev.evidenceId, ev);
    if (conflict) {
      ev.reasons.push("message_id_conflict");
      ev.verdict = EVIDENCE_STATUS.PENDING;
    } else {
      this.messageIndex.set(env.messageId, { fingerprint, evidenceId: ev.evidenceId });
    }
    if (ev.orderId && this.orders.has(ev.orderId)) this.orders.get(ev.orderId).evidenceIds.push(ev.evidenceId);

    this.adjudicate(ev, env, receivedAt);
    this.auditLog(receivedAt, "evidence_ingested", {
      evidenceId: ev.evidenceId,
      messageId: ev.messageId,
      orderId: ev.orderId,
      verdict: ev.verdict,
      status: ev.status,
      reasons: ev.reasons,
      transport: ev.transport,
      relayBadgeId: ev.relayBadgeId,
    });
    return {
      messageId: ev.messageId,
      evidenceId: ev.evidenceId,
      status: ev.status,
      verdict: ev.verdict,
      reasons: ev.reasons,
      duplicate: false,
    };
  }

  /**
   * 裁决一条设备事实。核心原则：
   * - 授权边界精确到 工单+房屋+步骤+人+工牌代际，跨户/跨单/跨范围一律硬拒绝；
   * - 资格、同意、密钥状态按事件观察时刻的权威时间线判断；
   * - 后台变更晚于事件、但尚未到达工牌水位时，事实保留为“待核”，不静默计为完成；
   * - 已在住户确认下开始的会话，普通断网不影响其收尾动作被采纳（授权在观察时刻有效即 verified）。
   */
  adjudicate(ev, env, receivedAt) {
    const t = ev.observedAt;
    const reasons = [...ev.reasons];
    const hardReject = [];

    const badge = this.badges.get(ev.badgeId);
    if (!badge) hardReject.push("unknown_device");
    if (badge && badge.keyId !== ev.keyId) hardReject.push("key_binding_mismatch");
    if (badge && ev.deviceEpoch !== badge.epoch) reasons.push("device_epoch_mismatch");

    const keyStateAtEvent = this.keyStateAt(ev.keyId, t);
    if (keyStateAtEvent !== "active") reasons.push(`key_${keyStateAtEvent}_at_observed_time`);

    const grant = ev.grantId ? this.grants.get(ev.grantId) : null;
    let grantState = null;
    if (!grant) {
      hardReject.push("grant_not_found");
    } else {
      grantState = this.grantStateAt(grant, t);
      if (grant.orderId !== ev.orderId || grant.householdId !== ev.householdId) {
        hardReject.push("scope_order_mismatch"); // 不得把同小区授权扩展到另一住户/工单
      }
      if (grant.workerId !== ev.workerId || grant.badgeId !== ev.badgeId) {
        hardReject.push("grant_actor_mismatch");
      }
      if (ev.stepCode && !grant.scopeSteps.includes(ev.stepCode)) {
        hardReject.push("scope_step_not_covered");
      }
      if (grant.bindingGeneration !== ev.deviceEpoch) reasons.push("grant_generation_mismatch");
      if (grantState !== "active") reasons.push(`grant_${grantState}_at_observed_time`);
    }

    // 步骤所需工种资质（按观察时刻）
    let qualificationOk = true;
    const order = ev.orderId ? this.orders.get(ev.orderId) : null;
    if (ev.stepCode && order) {
      const req = order.requiredSteps.find((s) => s.code === ev.stepCode);
      if (req?.qualTrade) {
        const qual = this.qualificationHoldsAt(ev.workerId, req.qualTrade, order.regionCode, t);
        if (!qual) {
          qualificationOk = false;
          reasons.push("qualification_not_held_at_observed_time");
        }
      }
    }

    // 住户确认/同意（动作类事实必须有现场确认；交接停手由交接见证覆盖）
    let consentOk = true;
    let linkedAttestationId = env.payload?.attestationId ?? null;
    const handoverId = env.payload?.handoverId ?? null;
    if (ACTION_TYPES.has(ev.type) || ev.type === "visit_started") {
      const isHandoverStop = env.payload?.purpose === "handover_stop" && handoverId;
      if (isHandoverStop) {
        const ho = this.handovers.get(handoverId);
        if (!ho || ho.orderId !== ev.orderId || ho.toWorkerId !== ev.workerId && ho.fromWorkerId !== ev.workerId) {
          consentOk = false;
          reasons.push("handover_boundary_invalid");
        } else {
          linkedAttestationId = ho.witnessAttestationId;
        }
      } else {
        const foundConfirmation = this.findConfirmation(ev.orderId, ev.workerId, ev.stepCode, t, linkedAttestationId);
        if (foundConfirmation) {
          if (!linkedAttestationId) linkedAttestationId = foundConfirmation.attestationId;
        } else {
          consentOk = false;
          reasons.push("resident_confirmation_missing");
        }
      }
      // 撤回同意独立判断（即使动作缺少签收，也要把撤回时间线写入裁决原因）
      if (consentOk || reasons.includes("resident_confirmation_missing")) {
        const withdrawnAt = this.withdrawalAtFor(ev.orderId, ev.workerId, t);
        if (withdrawnAt !== null && withdrawnAt <= t) {
          const reconfirmed = this.attestationsAfter(ev.orderId, ev.workerId, withdrawnAt, t);
          if (!reconfirmed) {
            consentOk = false;
            reasons.push("consent_withdrawn_before_event");
          }
        }
      }
    }

    // 设备可知性：事件盖章水位之后、观察时刻之前的权威变更数量
    const knownRevisionAtT = this.audit.reduce((max, a) => (a.at <= t ? Math.max(max, a.revision ?? 0) : max), 0);
    const snapshot = ev.snapshotRevision ?? 0;
    const deviceKnewChanges = snapshot >= knownRevisionAtT;
    ev.deviceKnewChanges = deviceKnewChanges;
    ev.knownRevisionAtEvent = knownRevisionAtT;
    ev.linkedAttestationId = linkedAttestationId;

    if (hardReject.length) {
      ev.status = EVIDENCE_STATUS.REJECTED;
      ev.verdict = EVIDENCE_STATUS.REJECTED;
      ev.reasons = Array.from(new Set([...reasons, ...hardReject]));
      ev.decision = "hard_reject";
      return ev;
    }

    // 交接边界停手：由有效交接记录与住户交接见证覆盖，作为旧阶段的收尾事实采信，
    // 即便旧授权在同一时刻已被交接流程终止（终止与停手是同一场见证的两个侧面）。
    const handoverStopId = ev.payload?.purpose === "handover_stop" ? ev.payload?.handoverId : null;
    if (handoverStopId) {
      const ho = this.handovers.get(handoverStopId);
      const linked =
        ho && ho.status === "effective" && ho.orderId === ev.orderId && ho.fromWorkerId === ev.workerId;
      if (linked) {
        ev.status = EVIDENCE_STATUS.VERIFIED;
        ev.verdict = EVIDENCE_STATUS.VERIFIED;
        ev.authorityMode = "handover_boundary";
        ev.linkedAttestationId = ho.witnessAttestationId;
        ev.reasons = [];
        ev.decision = "accepted";
        return ev;
      }
      reasons.push("handover_boundary_invalid");
    }

    const authorityTimelineOk =
      grantState === "active" && qualificationOk && consentOk && keyStateAtEvent === "active" &&
      !reasons.includes("device_epoch_mismatch") && !reasons.includes("grant_generation_mismatch");

    if (authorityTimelineOk) {
      ev.status = EVIDENCE_STATUS.VERIFIED;
      ev.verdict = EVIDENCE_STATUS.VERIFIED;
      ev.authorityMode = deviceKnewChanges ? "current" : "snapshot_lagged_but_valid";
      ev.reasons = reasons.filter((r) => r.endsWith("mismatch") === false);
      ev.decision = "accepted";
      return ev;
    }

    // 权威链存在瑕疵：事实永久保存，进入待核证据队列，不直接充当完成依据
    ev.status = EVIDENCE_STATUS.PENDING;
    ev.verdict = EVIDENCE_STATUS.PENDING;
    if (!deviceKnewChanges) ev.pendingReason = "late_authority_change";
    else if (reasons.includes("consent_withdrawn_before_event")) ev.pendingReason = "stale_after_withdrawal_known";
    else ev.pendingReason = "authority_context_conflict";
    ev.reasons = Array.from(new Set(reasons));
    ev.decision = "needs_review";
    return ev;
  }

  findConfirmation(orderId, workerId, stepCode, t, explicitId) {
    if (explicitId) {
      const att = this.attestations.get(explicitId);
      if (att && att.orderId === orderId && att.status === "active") return att;
      return null;
    }
    const candidates = [...this.attestations.values()].filter(
      (a) =>
        a.orderId === orderId &&
        a.status === "active" &&
        (a.workerId === workerId || a.workerId === null) &&
        (a.at <= t + 5 * 60_000) && // 签收可略晚于动作（同次到访）
        a.at >= t - 60 * 60_000 &&
        [ATTESTATION.IDENTITY_SCOPE_CONFIRM, ATTESTATION.STEP_CONFIRM, ATTESTATION.DELIVERY_WITNESS].includes(a.type),
    );
    if (!stepCode) return candidates[0] ?? null;
    return (
      candidates.find((a) => {
        if (a.type === ATTESTATION.DELIVERY_WITNESS) return true; // 交付见证覆盖整单结果
        if (a.type === ATTESTATION.IDENTITY_SCOPE_CONFIRM) return ENTRY_STEPS.has(stepCode) || stepCode === "short_inspection";
        return !a.stepCode || a.stepCode === stepCode || (Array.isArray(a.payload?.confirmedSteps) && a.payload.confirmedSteps.includes(stepCode));
      }) ?? null
    );
  }

  confirmationExists(orderId, workerId, stepCode, t, explicitId) {
    return !!this.findConfirmation(orderId, workerId, stepCode, t, explicitId);
  }

  withdrawalAtFor(orderId, workerId, t) {
    let latest = null;
    for (const a of this.attestations.values()) {
      if (a.orderId !== orderId || a.type !== ATTESTATION.WITHDRAW) continue;
      if (a.workerId && workerId && a.workerId !== workerId) continue;
      if (a.at <= t && (latest === null || a.at > latest)) latest = a.at;
    }
    return latest;
  }

  attestationsAfter(orderId, workerId, since, t) {
    return [...this.attestations.values()].some(
      (a) =>
        a.orderId === orderId &&
        a.at > since &&
        a.at <= t + 5 * 60_000 &&
        [ATTESTATION.IDENTITY_SCOPE_CONFIRM, ATTESTATION.STEP_CONFIRM].includes(a.type) &&
        (a.workerId === workerId || !a.workerId),
    );
  }

  /** 调度/稽核复核待核证据：采纳后才可计入步骤完成；驳回则永不计入。 */
  reviewEvidence(evidenceId, { decision, reviewerId, note = "", at }) {
    const ev = this.evidence.get(evidenceId);
    if (!ev) throw new DomainError("evidence_unknown", `证据不存在：${evidenceId}`);
    if (ev.status !== EVIDENCE_STATUS.PENDING) {
      throw new DomainError("evidence_not_pending", `证据当前状态为 ${ev.status}，无需复核`);
    }
    const t = this.now(at);
    ev.reviewedBy = reviewerId;
    ev.reviewedAt = t;
    ev.reviewNote = note;
    if (decision === "accept") {
      ev.status = EVIDENCE_STATUS.VERIFIED_REVIEWED;
      ev.verdict = EVIDENCE_STATUS.VERIFIED_REVIEWED;
      ev.decision = "review_accepted";
    } else if (decision === "reject") {
      ev.status = EVIDENCE_STATUS.REVIEW_REJECTED;
      ev.verdict = EVIDENCE_STATUS.REVIEW_REJECTED;
      ev.decision = "review_rejected";
    } else {
      throw new DomainError("bad_request", "复核决定必须是 accept 或 reject");
    }
    this.bump(at, "evidence_reviewed", evidenceId, { decision, reviewerId });
    this.auditLog(at, "evidence_reviewed", { evidenceId, decision, reviewerId, note });
    return ev;
  }

  // ---------------------------------------------------------------- 查询视图

  /** 工单完整核对视图：分段执行、授权链、同意/见证、交接、预约、证据状态与分桶。 */
  buildOrderView(orderId, at = this.clock.now()) {
    const order = this.orders.get(orderId);
    if (!order) throw new DomainError("order_unknown", `工单不存在：${orderId}`);
    const t = at;
    const household = this.households.get(order.householdId);
    const evidences = order.evidenceIds.map((id) => this.evidence.get(id)).filter(Boolean);
    const visibleEv = evidences.filter((e) => e.observedAt <= t + 1000);

    const segmentsByStep = new Map();
    for (const step of order.requiredSteps) {
      const segs = visibleEv
        .filter(
          (e) =>
            e.stepCode === step.code &&
            (e.status === EVIDENCE_STATUS.VERIFIED || e.status === EVIDENCE_STATUS.VERIFIED_REVIEWED),
        )
        .sort((a, b) => a.observedAt - b.observedAt || a.sequence - b.sequence);
      if (segs.length) segmentsByStep.set(step.code, segs.map((e) => this.segmentOf(e)));
    }
    const coveredSteps = new Set(segmentsByStep.keys());
    const missingSteps = order.requiredSteps.filter((s) => !coveredSteps.has(s.code)).map((s) => s.code);

    const attestations = [...this.attestations.values()]
      .filter((a) => a.orderId === orderId && a.at <= t + 1000)
      .sort((a, b) => a.at - b.at);
    const deliveryWitnesses = attestations.filter(
      (a) => a.type === ATTESTATION.DELIVERY_WITNESS && a.result === "confirmed" && a.status === "active",
    );
    const handovers = order.handoverIds.map((id) => this.handovers.get(id)).filter(Boolean);
    const grants = order.assignmentIds.map((id) => this.grants.get(id)).filter(Boolean);
    const pendingEvidence = visibleEv.filter((e) => e.status === EVIDENCE_STATUS.PENDING);
    const rejectedEvidence = visibleEv.filter((e) => e.status === EVIDENCE_STATUS.REJECTED || e.status === EVIDENCE_STATUS.REVIEW_REJECTED);
    const leaves = visibleEv.filter((e) => e.type === "visit_left");

    const sessionAtt = attestations.find((a) => a.type === ATTESTATION.IDENTITY_SCOPE_CONFIRM);
    const sessionStartedAt = sessionAtt?.at ?? null;
    const closureReady = missingSteps.length === 0 && deliveryWitnesses.length > 0;

    const activeGrantsAt = grants.filter((g) => this.grantStateAt(g, t) === "active");
    const owner = order.ownerWorkerId ? this.people.get(order.ownerWorkerId) : null;
    const bucket = this.computeBucket({ order, t, closedAt: order.closedAt, closureReady, pendingEvidence, sessionStartedAt, missingSteps, activeGrantsAt });

    return {
      orderId,
      title: order.title,
      householdId: order.householdId,
      householdAddress: household?.address ?? "",
      residentId: order.residentId,
      regionCode: order.regionCode,
      requiredSteps: order.requiredSteps,
      appointment: order.appointment ? this.appointmentView(order.appointment, t) : null,
      ownerWorkerId: order.ownerWorkerId,
      ownerLabel: owner?.label ?? order.ownerWorkerId,
      bucket,
      bucketLabel: BUCKET_LABEL[bucket],
      sessionStartedAt,
      closureReady,
      closedAt: order.closedAt,
      closure: order.closure ? this.closureView(order.closure) : null,
      missingSteps,
      segments: order.requiredSteps.flatMap((s) =>
        (segmentsByStep.get(s.code) ?? []).map((seg) => ({ stepCode: s.code, stepLabel: s.label, ...seg })),
      ),
      leaves: leaves.map((e) => this.segmentOf(e)),
      attestations: attestations.map((a) => this.attestationView(a)),
      deliveryWitnesses: deliveryWitnesses.map((a) => this.attestationView(a)),
      handovers: handovers.map((h) => this.handoverView(h)),
      grants: grants.map((g) => this.grantView(g, t)),
      evidence: visibleEv.map((e) => this.evidenceView(e)),
      pendingEvidence: pendingEvidence.map((e) => this.evidenceView(e)),
      rejectedEvidence: rejectedEvidence.map((e) => this.evidenceView(e)),
      presence: this.presence.filter((p) => p.orderId === orderId && p.at <= t + 1000),
      offers: order.offerIds.map((id) => this.offers.get(id)).filter(Boolean),
      timeline: this.audit.filter((a) => a.ref === orderId || (a.detail?.orderId === orderId)).slice(-80),
    };
  }

  computeBucket({ order, t, closedAt, closureReady, pendingEvidence, sessionStartedAt, missingSteps, activeGrantsAt }) {
    if (closedAt) return BUCKET.DELIVERED;
    if (closureReady) return BUCKET.DELIVERED;
    if (pendingEvidence.length > 0) return BUCKET.EVIDENCE_PENDING;
    const hasWrapupRemaining = missingSteps.some((code) => {
      const step = order.requiredSteps.find((s) => s.code === code);
      return ["safe_close", "meter_check", "short_inspection"].includes(code) || step?.qualTrade;
    });
    if (sessionStartedAt && missingSteps.length > 0 && hasWrapupRemaining) return BUCKET.WRAPUP_CONTINUABLE;
    if (activeGrantsAt.length > 0) return BUCKET.ENTRY_ALLOWED;
    return BUCKET.BLOCKED;
  }

  appointmentView(appointment, t) {
    return {
      start: appointment.start,
      end: appointment.end,
      status: appointment.status,
      current: t >= appointment.start - 60_000 && t <= appointment.end + 30 * 60_000,
      history: appointment.history ?? [],
    };
  }

  segmentOf(e) {
    return {
      evidenceId: e.evidenceId,
      messageId: e.messageId,
      workerId: e.workerId,
      badgeId: e.badgeId,
      keyId: e.keyId,
      deviceEpoch: e.deviceEpoch,
      grantId: e.grantId,
      type: e.type,
      observedAt: e.observedAt,
      receivedAt: e.receivedAt,
      verdict: e.verdict,
      status: e.status,
      reviewed: e.status === EVIDENCE_STATUS.VERIFIED_REVIEWED,
      attestationId: e.linkedAttestationId ?? e.payload?.attestationId ?? null,
      relayBadgeId: e.relayBadgeId,
      pendingReason: e.pendingReason ?? null,
    };
  }

  attestationView(a) {
    return {
      attestationId: a.attestationId,
      at: a.at,
      residentId: a.residentId,
      type: a.type,
      workerId: a.workerId,
      badgeId: a.badgeId,
      grantId: a.grantId,
      stepCode: a.stepCode,
      result: a.result,
      status: a.status,
      withdrawnAt: a.withdrawnAt,
      payload: a.payload,
      hasProof: !!a.proof,
    };
  }

  handoverView(h) {
    return { ...h };
  }

  grantView(g, t) {
    return {
      grantId: g.grantId,
      orderId: g.orderId,
      householdId: g.householdId,
      workerId: g.workerId,
      badgeId: g.badgeId,
      bindingGeneration: g.bindingGeneration,
      keyId: g.keyId,
      scopeSteps: g.scopeSteps,
      issuedAt: g.issuedAt,
      validFrom: g.validFrom,
      expiresAt: g.expiresAt,
      revision: g.revision,
      status: g.status,
      stateAtQuery: this.grantStateAt(g, t),
      reason: g.reason,
      signatureValid: this.verifyGrantSignature(g),
      transitions: g.transitions,
    };
  }

  evidenceView(e) {
    return {
      evidenceId: e.evidenceId,
      messageId: e.messageId,
      envelopeId: e.envelopeId,
      orderId: e.orderId,
      householdId: e.householdId,
      workerId: e.workerId,
      badgeId: e.badgeId,
      keyId: e.keyId,
      deviceEpoch: e.deviceEpoch,
      sequence: e.sequence,
      type: e.type,
      stepCode: e.stepCode,
      grantId: e.grantId,
      observedAt: e.observedAt,
      receivedAt: e.receivedAt,
      snapshotRevision: e.snapshotRevision,
      deviceKnewChanges: e.deviceKnewChanges ?? null,
      verdict: e.verdict,
      status: e.status,
      reasons: e.reasons,
      pendingReason: e.pendingReason ?? null,
      transport: e.transport,
      relayBadgeId: e.relayBadgeId,
      reviewedBy: e.reviewedBy,
      reviewNote: e.reviewNote,
      payload: e.payload,
    };
  }

  closureView(c) {
    return {
      closureId: c.closureId,
      orderId: c.orderId,
      closedAt: c.closedAt,
      closedBy: c.closedBy,
      segmentCount: c.segments.length,
      segments: c.segments,
      witnesses: c.witnesses,
      handovers: c.handovers,
      grantIds: c.grantIds,
      evidenceIds: c.evidenceIds,
    };
  }

  /** 人员/工牌侧上下文：资质当前状态、工牌密钥状态、各工单授权与进入/收尾判定。 */
  workerContext(workerId, at = this.clock.now()) {
    const t = at;
    const person = this.people.get(workerId);
    const badges = [...this.badges.values()].filter((b) => b.workerId === workerId);
    const access = [];
    for (const order of this.orders.values()) {
      const grants = [...this.grants.values()].filter((g) => g.orderId === order.orderId && g.workerId === workerId);
      if (!grants.length) continue;
      const grantChecks = grants.map((g) => {
        const state = this.grantStateAt(g, t);
        const badge = this.badges.get(g.badgeId);
        const qualChecks = g.scopeSteps.map((code) => {
          const req = order.requiredSteps.find((s) => s.code === code);
          if (!req?.qualTrade) return { step: code, qualTrade: null, ok: true };
          return { step: code, qualTrade: req.qualTrade, ok: !!this.qualificationHoldsAt(workerId, req.qualTrade, order.regionCode, t) };
        });
        const badgeOk = badge && badge.keyStatus === "active" && badge.epoch === g.bindingGeneration;
        const authorized = state === "active" && badgeOk && qualChecks.every((q) => q.ok);
        return {
          grantId: g.grantId,
          scopeSteps: g.scopeSteps,
          state,
          authorized,
          badgeId: g.badgeId,
          bindingGeneration: g.bindingGeneration,
          badgeKeyStatus: badge?.keyStatus ?? null,
          qualChecks,
          signatureValid: this.verifyGrantSignature(g),
        };
      });
      const view = this.buildOrderView(order.orderId, t);
      const hasActive = grantChecks.some((g) => g.authorized);
      const owns = order.ownerWorkerId === workerId;
      access.push({
        orderId: order.orderId,
        householdId: order.householdId,
        bucket: view.bucket,
        owner: owns,
        canEnter: hasActive,
        canContinueWrapup:
          hasActive &&
          view.sessionStartedAt &&
          view.missingSteps.some((code) => {
            const g = grants.find((x) => this.grantStateAt(x, t) === "active" && x.scopeSteps.includes(code));
            return !!g;
          }),
        grantChecks,
      });
    }
    return {
      workerId,
      label: person?.label ?? workerId,
      role: person?.kind ?? "worker",
      qualifications: this.workerQualificationsAt(workerId, t),
      badges: badges.map((b) => ({
        badgeId: b.badgeId,
        epoch: b.epoch,
        keyId: b.keyId,
        status: b.status,
        keyStatus: b.keyStatus,
        keyStateAtNow: this.keyStateAt(b.keyId, t),
        stateChanges: b.stateChanges,
      })),
      access,
    };
  }

  /** 调度看板：四个主分桶 + 复核队列 + 人员/工牌概览。 */
  board(at = this.clock.now()) {
    const t = at;
    const orders = [...this.orders.values()].map((o) => this.buildOrderView(o.orderId, t));
    const buckets = { entry_allowed: 0, wrapup_continuable: 0, evidence_pending: 0, delivered: 0, blocked: 0 };
    for (const o of orders) buckets[o.bucket] = (buckets[o.bucket] ?? 0) + 1;
    const reviewQueue = [...this.evidence.values()]
      .filter((e) => e.status === EVIDENCE_STATUS.PENDING)
      .map((e) => this.evidenceView(e))
      .sort((a, b) => a.receivedAt - b.receivedAt);
    const workers = [...this.people.values()].filter((p) => p.kind === "worker").map((p) => this.workerContext(p.id, t));
    const badges = [...this.badges.values()].map((b) => ({
      badgeId: b.badgeId,
      workerId: b.workerId,
      epoch: b.epoch,
      status: b.status,
      keyStatus: b.keyStatus,
    }));
    return {
      at: t,
      revision: this.revision,
      buckets,
      bucketLabels: BUCKET_LABEL,
      orders: orders.map((o) => ({
        orderId: o.orderId,
        title: o.title,
        householdId: o.householdId,
        residentId: o.residentId,
        bucket: o.bucket,
        bucketLabel: o.bucketLabel,
        ownerWorkerId: o.ownerWorkerId,
        ownerLabel: o.ownerLabel,
        missingSteps: o.missingSteps,
        segmentCount: o.segments.length,
        pendingCount: o.pendingEvidence.length,
        closedAt: o.closedAt,
        appointment: o.appointment ? { start: o.appointment.start, end: o.appointment.end, status: o.appointment.status } : null,
      })),
      reviewQueue,
      workers,
      badges,
    };
  }

  residentVerify(residentId, orderId, at = this.clock.now()) {
    const order = this.orders.get(orderId);
    if (!order) throw new DomainError("order_unknown", `工单不存在：${orderId}`);
    if (order.residentId !== residentId) throw new DomainError("resident_mismatch", "无权核对该工单");
    const view = this.buildOrderView(orderId, at);
    const workerIds = new Set(view.segments.map((s) => s.workerId).filter(Boolean));
    if (view.ownerWorkerId) workerIds.add(view.ownerWorkerId);
    if (view.deliveryWitnesses[0]?.workerId) workerIds.add(view.deliveryWitnesses[0].workerId);
    const workers = [...workerIds].map((id) => ({
      workerId: id,
      label: this.people.get(id)?.label ?? id,
      qualifications: this.workerQualificationsAt(id, at),
      badges: [...this.badges.values()].filter((b) => b.workerId === id).map((b) => ({
        badgeId: b.badgeId,
        epoch: b.epoch,
        keyStatus: b.keyStatus,
        status: b.status,
      })),
    }));
    const checks = [
      { name: "工牌签名与设备密钥", ok: view.grants.every((g) => g.signatureValid) || view.grants.length === 0 },
      { name: "授权精确匹配本工单与服务范围", ok: view.grants.length > 0 && view.grants.every((g) => g.orderId === orderId) },
      {
        name: "作业人员具备所需工种/区域资质",
        ok: view.segments.every((s) => {
          const step = order.requiredSteps.find((x) => x.code === s.stepCode);
          if (!step?.qualTrade) return true;
          return !!this.qualificationHoldsAt(s.workerId, step.qualTrade, order.regionCode, s.observedAt);
        }),
      },
      { name: "每个动作均有现场确认", ok: view.segments.length > 0 && view.segments.every((s) => s.attestationId) },
      { name: "住户交付见证", ok: view.deliveryWitnesses.length > 0 },
      { name: "无未核异常证据", ok: view.pendingEvidence.length === 0 },
    ];
    return { residentId, order: view, workers, checks, verifiable: checks.every((c) => c.ok) };
  }

  /** 后台结单：只汇总已验证动作与住户见证，绝不能凭空制造工牌执行。 */
  closeOrder(orderId, { actorId = "scheduler-desk", at, force = false } = {}) {
    const t = this.now(at);
    const order = this.orders.get(orderId);
    if (!order) throw new DomainError("order_unknown", `工单不存在：${orderId}`);
    if (order.closedAt) return order.closure;
    const view = this.buildOrderView(orderId, t);
    if (!view.closureReady && !force) {
      throw new DomainError("closure_requirements_missing", "结单条件不满足：需要全部步骤的已验证动作与住户交付见证", {
        missingSteps: view.missingSteps,
        deliveryWitnesses: view.deliveryWitnesses.length,
        pendingEvidence: view.pendingEvidence.map((e) => e.evidenceId),
      });
    }
    const closure = {
      closureId: randomId("CL"),
      orderId,
      closedAt: t,
      closedBy: actorId,
      segments: view.segments,
      witnesses: view.deliveryWitnesses.map((a) => ({
        attestationId: a.attestationId,
        residentId: a.residentId,
        at: a.at,
        result: a.result,
        payload: a.payload,
      })),
      handovers: view.handovers.map((h) => ({
        handoverId: h.handoverId,
        fromWorkerId: h.fromWorkerId,
        toWorkerId: h.toWorkerId,
        effectiveAt: h.effectiveAt,
        witnessAttestationId: h.witnessAttestationId,
        remainingSteps: h.remainingSteps,
      })),
      grantIds: view.grants.map((g) => g.grantId),
      evidenceIds: [...new Set(view.segments.map((s) => s.evidenceId))],
    };
    order.closedAt = t;
    order.closure = closure;
    this.bump(at, "order_closed", orderId, { actorId, segmentCount: closure.segments.length, witnessCount: closure.witnesses.length });
    this.auditLog(at, "closure_created", { orderId, closureId: closure.closureId });
    return closure;
  }
}

function pickSigned(source, fields) {
  const out = {};
  for (const field of fields) out[field] = source[field] ?? null;
  return out;
}

const BUCKET_LABEL = {
  entry_allowed: "可进入",
  wrapup_continuable: "可继续收尾",
  evidence_pending: "待核证据",
  delivered: "已经交付",
  blocked: "无法办理",
};
