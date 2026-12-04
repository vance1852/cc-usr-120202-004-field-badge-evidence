/** 领域常量：身份空间、步骤、事件、见证类型与查询分桶。 */

export const ROLE = {
  SCHEDULER: "scheduler",
  TECHNICIAN: "technician",
  RESIDENT: "resident_witness",
  DESK: "desk",
};

/** 工单要求的服务步骤代码（可由批次数据扩展，这里给出内置语义）。 */
export const STEP = {
  START: "start", // 开始 + 身份/范围核验
  IDENTITY_VERIFY: "identity_verify",
  KEY_OPERATION: "key_operation", // 关键操作
  SAFE_CLOSE: "safe_close", // 安全收尾
  METER_CHECK: "meter_check", // 计量/表具检查（需专项资质）
  SHORT_INSPECT: "short_inspection", // 短时段入户检查
};

export const BADGE_EVENT = {
  VISIT_STARTED: "visit_started",
  ARRIVAL: "arrival_recorded",
  ACTION: "action_recorded",
  LEFT: "visit_left",
  EVIDENCE: "evidence_recorded",
};

/** 住户/调度入口的见证与同意类型。 */
export const ATTESTATION = {
  IDENTITY_SCOPE_CONFIRM: "identity_scope_confirm", // 住户通过工牌确认身份与服务范围
  STEP_CONFIRM: "step_confirm", // 对已完成动作的现场签收
  JOIN_ALLOW: "join_allow", // 允许另一名维修员加入本工单（仅限本工单）
  ROUTING_CONSENT: "routing_consent", // 同意保留原人/移交两条路径
  HANDOVER_WITNESS: "handover_witness", // 当场见证停手与交接
  DELIVERY_WITNESS: "delivery_witness", // 对交付结果的见证
  WITHDRAW: "withdraw_consent", // 撤回同意
  RESCHEDULE_SIGN: "reschedule_sign", // 签署新预约时间
  PRESENCE: "presence_note", // 到场事实（不等于授权）
};

/** 查询看板的四个主分桶（外加 blocked 异常态）。 */
export const BUCKET = {
  ENTRY_ALLOWED: "entry_allowed", // 可进入：当前存在有效的、精确到工单/范围的授权
  WRAPUP_CONTINUABLE: "wrapup_continuable", // 可继续收尾：已在住户确认下开始，剩余收尾仍有授权
  EVIDENCE_PENDING: "evidence_pending", // 待核证据：事件需人工/调度核验
  DELIVERED: "delivered", // 已经交付：动作证据齐全且有住户交付见证（可结单/已结单）
  BLOCKED: "blocked",
};

export const BUCKET_LABEL = {
  entry_allowed: "可进入",
  wrapup_continuable: "可继续收尾",
  evidence_pending: "待核证据",
  delivered: "已经交付",
  blocked: "无法办理",
};

/** 证据裁决状态。 */
export const EVIDENCE_STATUS = {
  VERIFIED: "verified",
  VERIFIED_REVIEWED: "verified_reviewed",
  PENDING: "pending",
  REJECTED: "rejected",
  REVIEW_REJECTED: "review_rejected",
  DUPLICATE: "duplicate",
};

export class DomainError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "DomainError";
    this.code = code;
    this.details = details;
  }
}

export function asError(err) {
  if (err instanceof DomainError) return err;
  return new DomainError("internal_error", err?.message ?? String(err));
}
