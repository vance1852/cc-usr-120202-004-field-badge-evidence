import crypto from "node:crypto";

/**
 * 基于 Node 内置 crypto 的 Ed25519 签名工具（项目无第三方运行依赖）。
 * 后台持有授权签发私钥；工牌持有各自设备密钥对；住户见证使用住户密钥。
 * 密钥状态（active / lost / revoked）由领域层维护，密码学验证只证明“谁签的”。
 */

export function generateEd25519KeyPair() {
  return crypto.generateKeyPairSync("ed25519");
}

export function signEd25519(privateKey, payloadText) {
  return crypto.sign(null, Buffer.from(payloadText, "utf8"), privateKey).toString("base64url");
}

export function verifyEd25519(publicKeyOrPem, payloadText, signatureB64) {
  if (!signatureB64) return false;
  try {
    const key =
      typeof publicKeyOrPem === "string" ? crypto.createPublicKey(publicKeyOrPem) : publicKeyOrPem;
    return crypto.verify(
      null,
      Buffer.from(payloadText, "utf8"),
      key,
      Buffer.from(signatureB64, "base64url"),
    );
  } catch {
    return false;
  }
}

export function publicPem(keyPair) {
  return keyPair.publicKey.export({ type: "spki", format: "pem" });
}

export function randomId(prefix) {
  return `${prefix}-${crypto.randomBytes(6).toString("hex")}`;
}
