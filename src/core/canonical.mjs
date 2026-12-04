import { createHash } from "node:crypto";

/**
 * 稳定序列化：对象键按字典序排序，数组保持顺序。
 * 用于工牌消息签名、授权能力签名与证据指纹，保证同一事实在任何链路下字节一致。
 */
export function stableStringify(value) {
  return JSON.stringify(normalize(value));
}

function normalize(value) {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(normalize);
  const out = {};
  for (const key of Object.keys(value).sort()) {
    if (value[key] === undefined) continue;
    out[key] = normalize(value[key]);
  }
  return out;
}

export function sha256Text(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function fingerprintOf(payload) {
  return sha256Text(stableStringify(payload));
}

/** 从对象中挑选指定字段，组成参与签名的载荷（排除 signature / 接收封装字段）。 */
export function pickSigned(source, fields) {
  const out = {};
  for (const field of fields) out[field] = source[field] ?? null;
  return out;
}
