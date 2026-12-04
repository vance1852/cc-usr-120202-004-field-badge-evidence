import { stableStringify } from "../core/canonical.mjs";
import {
  generateEd25519KeyPair,
  signEd25519,
  verifyEd25519,
  publicPem,
} from "../core/crypto-kit.mjs";
import { ENVELOPE_SIGN_FIELDS } from "../core/system.mjs";

let envelopeCounter = 0;

/**
 * 本地工牌回放模拟器：
 * - 持有设备 Ed25519 私钥，对消息签名；
 * - 保存后台签发的授权能力并用内置后台公钥独立验签（模拟工牌侧可验证）；
 * - 维护同步水位（badgeSnapshotRevision）与离线发送队列；
 * - 支持重复投递、乱序批量、替换工牌中继补传旧工牌消息。
 */
export class BadgeSim {
  constructor(sys, { badgeId, workerId, epoch = 1, keyId, clock }) {
    this.sys = sys;
    this.clock = clock;
    this.badgeId = badgeId;
    this.workerId = workerId;
    this.epoch = epoch;
    this.keyId = keyId;
    const pair = generateEd25519KeyPair();
    this.keyPair = pair;
    this.publicPem = publicPem(pair);
    sys.registerBadge({ badgeId, workerId, epoch, keyId, publicKey: pair.publicKey, at: clock.now() });
    this.serverPublicPem = sys.serverPublicPem;
    this.sequence = 0;
    this.watermark = 0;
    this.queue = [];
    this.sent = new Map();
    this.online = true;
  }

  /** 工牌向后台同步状态/授权，推进自己的已知版本水位。 */
  sync(at) {
    if (at !== undefined) this.clock.set(at);
    const snap = this.sys.badgeSync(this.badgeId);
    this.watermark = snap.revision;
    return snap;
  }

  /** 工牌侧验证授权能力签名（不依赖服务端内存对象，走公钥验签）。 */
  verifyGrantOnDevice(grant) {
    const payload = {};
    for (const f of ["grantId", "orderId", "householdId", "workerId", "badgeId", "bindingGeneration", "keyId", "scopeSteps", "issuedAt", "validFrom", "expiresAt", "revision"]) {
      payload[f] = grant[f] ?? null;
    }
    return verifyEd25519(this.serverPublicPem, stableStringify(payload), grant.signature);
  }

  signEnvelope(core) {
    return signEd25519(this.keyPair.privateKey, stableStringify(core));
  }

  /** 记录一条设备事实（离线也可调用），返回带签名的消息封装。 */
  record({
    messageId,
    type,
    stepCode = null,
    orderId,
    householdId,
    grantId,
    observedAt,
    sequence,
    payload = {},
    snapshotRevision,
  }) {
    this.sequence += 1;
    const core = {
      messageId: messageId ?? `msg-${this.badgeId}-${this.sequence}-${Date.now().toString(36)}`,
      deviceId: this.badgeId,
      keyId: this.keyId,
      deviceEpoch: this.epoch,
      sequence: sequence ?? this.sequence,
      observedAt: observedAt ?? this.clock.now(),
      badgeSnapshotRevision: snapshotRevision ?? this.watermark,
      grantId,
      type,
      stepCode,
      orderId,
      householdId,
      payload,
    };
    const env = {
      envelopeId: `env-${this.badgeId}-${++envelopeCounter}`,
      ...core,
      signature: this.signEnvelope(core),
    };
    this.sent.set(env.messageId, env);
    this.queue.push(env);
    return env;
  }

  /** 立即把一条已记录消息送入入口（可指定接收时间与链路）。 */
  send(env, receivedAt, meta = {}) {
    this.queue = this.queue.filter((e) => e !== env);
    return this.sys.ingestEnvelope(env, { receivedAt, ...meta });
  }

  /** 网络恢复后按观察顺序冲刷离线队列。 */
  flush(receivedAt, meta = {}) {
    const queued = this.queue.splice(0);
    queued.sort((a, b) => a.observedAt - b.observedAt || a.sequence - b.sequence);
    return queued.map((env) => this.sys.ingestEnvelope(env, { receivedAt, ...meta }));
  }

  /** 同一原始 messageId 经新的接收封装重复到达（envelopeId 不同，签名核心不变）。 */
  redeliver(messageId, receivedAt, meta = {}) {
    const original = this.sent.get(messageId);
    if (!original) throw new Error(`未知 messageId：${messageId}`);
    const copy = { ...original, envelopeId: `env-redeliver-${++envelopeCounter}` };
    return this.sys.ingestEnvelope(copy, { receivedAt, ...meta });
  }

  /**
   * 替换工牌中继补传：由新工牌链路提交旧工牌签名的原始消息。
   * 每条消息仍用旧密钥验签，服务端按旧设备事实归档，并记录中继来源。
   */
  relay(envelopes, receivedAt, relayBadgeId) {
    return this.sys.ingestBatch(envelopes, { receivedAt, relayBadgeId, transport: "replacement_relay" });
  }
}

/** 构造一条由任意已登记工牌密钥签名的封装（用于安全探针/跨设备尝试）。 */
export function signEnvelopeWithBadge(sys, badgeId, keyId, keyPair, core) {
  const badge = sys.badges.get(badgeId);
  if (!badge) throw new Error(`未知工牌 ${badgeId}`);
  const full = {
    envelopeId: `env-probe-${++envelopeCounter}`,
    ...core,
    deviceId: badgeId,
    keyId,
    deviceEpoch: badge.epoch,
    signature: signEd25519(keyPair.privateKey, stableStringify(core)),
  };
  return full;
}
