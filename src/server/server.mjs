import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DomainSystem } from "../core/system.mjs";
import { Clock, parseTime } from "../core/clock.mjs";
import { DomainError } from "../core/model.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CONSOLE_HTML = fs.readFileSync(path.join(HERE, "console.html"), "utf8");

function json(res, status, body) {
  const text = JSON.stringify(body, null, 2);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(text),
    "cache-control": "no-store",
  });
  res.end(text);
}

function errorStatus(code) {
  if (/unknown|not_found/.test(code)) return 404;
  if (/bad_request|bad_envelope|proof_invalid|invalid/.test(code)) return 400;
  return 409;
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 2_000_000) throw new DomainError("bad_request", "请求体过大");
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new DomainError("bad_request", "请求体不是合法 JSON");
  }
}

function t(body, key = "at") {
  return body[key] === undefined ? undefined : parseTime(body[key]);
}

/**
 * 创建零依赖 HTTP 服务。所有业务逻辑都在 DomainSystem 中，
 * HTTP 层只做路由、鉴权边界（本地合成部署）与序列化。
 */
export function createServer(system = new DomainSystem({ clock: new Clock() })) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const pathname = url.pathname.replace(/\/+$/, "") || "/";
    const query = Object.fromEntries(url.searchParams.entries());

    try {
      if (req.method === "GET" && (pathname === "/" || pathname === "/console" || pathname === "/index.html")) {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        return res.end(CONSOLE_HTML);
      }
      if (pathname === "/api/health" && req.method === "GET") {
        return json(res, 200, { ok: true, service: "cc-field-badge-evidence", revision: system.revision, time: system.clock.now(), demo: system.demo ?? null });
      }
      if (pathname === "/api/demo" && req.method === "GET") {
        return json(res, 200, { demo: system.demo ?? null });
      }

      if (!pathname.startsWith("/api/")) return json(res, 404, { error: "not_found", path: pathname });

      const body = ["POST", "PUT", "PATCH"].includes(req.method) ? await readBody(req) : {};
      const at = t(body) ?? (query.at ? parseTime(query.at) : undefined);
      const qat = query.at ? parseTime(query.at) : undefined;

      // ---- 看板与核对查询 ----
      if (pathname === "/api/board" && req.method === "GET") {
        return json(res, 200, system.board(qat));
      }
      let m;
      if ((m = pathname.match(/^\/api\/orders\/([^/]+)$/)) && req.method === "GET") {
        return json(res, 200, system.buildOrderView(decodeURIComponent(m[1]), qat));
      }
      if ((m = pathname.match(/^\/api\/resident\/([^/]+)\/verify\/([^/]+)$/)) && req.method === "GET") {
        return json(res, 200, system.residentVerify(decodeURIComponent(m[1]), decodeURIComponent(m[2]), qat));
      }
      if ((m = pathname.match(/^\/api\/resident\/([^/]+)\/orders$/)) && req.method === "GET") {
        const residentId = decodeURIComponent(m[1]);
        const orders = [...system.orders.values()].filter((o) => o.residentId === residentId);
        return json(res, 200, { residentId, orders: orders.map((o) => system.buildOrderView(o.orderId, qat)) });
      }
      if ((m = pathname.match(/^\/api\/worker\/([^/]+)\/context$/)) && req.method === "GET") {
        return json(res, 200, system.workerContext(decodeURIComponent(m[1]), qat));
      }
      if ((m = pathname.match(/^\/api\/badge\/([^/]+)\/context$/)) && req.method === "GET") {
        const badgeId = decodeURIComponent(m[1]);
        return json(res, 200, system.badgeSync(badgeId));
      }
      if (pathname === "/api/audit" && req.method === "GET") {
        return json(res, 200, { audit: system.audit.slice(-Number(query.limit ?? 200)) });
      }

      // ---- 调度/后台管理入口 ----
      if (pathname === "/api/admin/people" && req.method === "POST") {
        return json(res, 201, system.registerPerson({ id: body.id, kind: body.role ?? "worker", label: body.label ?? body.id }));
      }
      if (pathname === "/api/admin/households" && req.method === "POST") {
        return json(res, 201, system.registerHousehold({ id: body.id, residentId: body.residentId, regionCode: body.regionCode, address: body.address ?? "" }));
      }
      if (pathname === "/api/admin/qualifications" && req.method === "POST") {
        return json(
          res,
          201,
          system.addQualification({
            id: body.id,
            workerId: body.workerId,
            tradeCode: body.tradeCode,
            regionCode: body.regionCode,
            validFrom: parseTime(body.validFrom, system.clock.now()),
            validTo: parseTime(body.validTo, system.clock.now() + 30 * 86400000),
            status: body.status ?? "active",
            at,
          }),
        );
      }
      if ((m = pathname.match(/^\/api\/admin\/qualifications\/([^/]+)\/change$/)) && req.method === "POST") {
        return json(res, 200, system.changeQualification(decodeURIComponent(m[1]), { status: body.status, at, reason: body.reason ?? "" }));
      }
      if (pathname === "/api/admin/badges" && req.method === "POST") {
        // 本地合成服务：未提供公钥时由服务端生成设备密钥对并一次性返回私钥（模拟工牌 provisioning）
        const crypto = await import("node:crypto");
        const { generateEd25519KeyPair, publicPem } = await import("../core/crypto-kit.mjs");
        let publicKey;
        let provisioning = null;
        if (body.publicKeyPem) {
          publicKey = crypto.createPublicKey(body.publicKeyPem);
        } else {
          const keyPair = generateEd25519KeyPair();
          publicKey = keyPair.publicKey;
          provisioning = {
            keyId: body.keyId ?? `K-${body.badgeId}`,
            privateKeyPem: keyPair.privateKey.export({ type: "pkcs8", format: "pem" }),
            publicKeyPem: publicPem(keyPair),
          };
        }
        const badge = system.registerBadge({
          badgeId: body.badgeId,
          workerId: body.workerId,
          epoch: body.epoch ?? 1,
          keyId: body.keyId ?? `K-${body.badgeId}`,
          publicKey,
          at,
        });
        return json(res, 201, { badge, provisioning });
      }
      if ((m = pathname.match(/^\/api\/admin\/badges\/([^/]+)\/state$/)) && req.method === "POST") {
        return json(res, 200, system.setBadgeState(decodeURIComponent(m[1]), { keyStatus: body.keyStatus, status: body.status, at, reason: body.reason ?? "" }));
      }

      if (pathname === "/api/orders" && req.method === "POST") {
        return json(
          res,
          201,
          system.createOrder({
            orderId: body.orderId,
            householdId: body.householdId,
            residentId: body.residentId,
            regionCode: body.regionCode,
            title: body.title ?? body.orderId,
            requiredSteps: body.requiredSteps ?? [],
            appointment: body.appointment ?? null,
            at,
          }),
        );
      }
      if (pathname === "/api/dispatch" && req.method === "POST") {
        const grant = system.issueGrant({
          orderId: body.orderId,
          workerId: body.workerId,
          badgeId: body.badgeId,
          steps: body.steps ?? [],
          at,
          ttlMinutes: body.ttlMinutes,
          reason: body.reason ?? "dispatch",
        });
        return json(res, 201, { grant });
      }
      if ((m = pathname.match(/^\/api\/orders\/([^/]+)\/reassign$/)) && req.method === "POST") {
        return json(res, 200, system.reassignOrder({ orderId: decodeURIComponent(m[1]), toWorkerId: body.toWorkerId, badgeId: body.badgeId, steps: body.steps ?? [], at, reason: body.reason ?? "reassignment" }));
      }
      if ((m = pathname.match(/^\/api\/orders\/([^/]+)\/continue$/)) && req.method === "POST") {
        return json(res, 200, system.confirmContinue({ orderId: decodeURIComponent(m[1]), workerId: body.workerId, at, actorId: body.actorId ?? "scheduler-desk", note: body.note ?? "" }));
      }
      if ((m = pathname.match(/^\/api\/orders\/([^/]+)\/reschedule-offer$/)) && req.method === "POST") {
        const windows = (body.windows ?? []).map((w) => [parseTime(w[0], system.clock.now()), parseTime(w[1], system.clock.now() + 60000)]);
        return json(res, 201, system.offerReschedule({ orderId: decodeURIComponent(m[1]), windows, at, offeredBy: body.offeredBy ?? "scheduler", note: body.note ?? "" }));
      }
      if (pathname === "/api/resident/attest" && req.method === "POST") {
        return json(res, 201, system.recordAttestation({ ...body, at }));
      }
      if (pathname === "/api/handovers" && req.method === "POST") {
        return json(res, 201, system.recordHandover({ ...body, at }));
      }
      if (pathname === "/api/badge/sync" && req.method === "POST") {
        return json(res, 200, system.badgeSync(body.badgeId));
      }
      if (pathname === "/api/badge/events" && req.method === "POST") {
        const envelopes = body.envelopes ?? body.events ?? [];
        const results = system.ingestBatch(envelopes, { receivedAt: at ?? system.clock.now(), transport: body.transport ?? "network", relayBadgeId: body.relayBadgeId });
        return json(res, 200, { results });
      }
      if ((m = pathname.match(/^\/api\/evidence\/([^/]+)\/review$/)) && req.method === "POST") {
        return json(res, 200, system.reviewEvidence(decodeURIComponent(m[1]), { decision: body.decision, reviewerId: body.reviewerId ?? "dispatcher-01", note: body.note ?? "", at }));
      }
      if ((m = pathname.match(/^\/api\/orders\/([^/]+)\/close$/)) && req.method === "POST") {
        return json(res, 200, { closure: system.closeOrder(decodeURIComponent(m[1]), { actorId: body.actorId ?? "scheduler-desk", at, force: body.force === true }) });
      }

      return json(res, 404, { error: "route_not_found", method: req.method, path: pathname });
    } catch (err) {
      const domain = err instanceof DomainError ? err : new DomainError("internal_error", err?.message ?? String(err));
      return json(res, errorStatus(domain.code), { error: domain.code, message: domain.message, details: domain.details ?? {} });
    }
  });

  return server;
}

export function listen(server, port = Number(process.env.PORT ?? 4173), host = process.env.HOST ?? "127.0.0.1") {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      const address = server.address();
      resolve({ port: address.port, host: address.address ?? host, url: `http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${address.port}` });
    });
  });
}
