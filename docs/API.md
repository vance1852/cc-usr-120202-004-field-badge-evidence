# HTTP API 说明

零第三方依赖，Node.js 内置 `http`。默认监听 `127.0.0.1:4173`（`PORT`/`HOST` 可覆盖）。
所有请求/响应均为 JSON；时间字段接受 epoch 毫秒或 ISO 字符串。业务错误返回
`4xx/409 { error, message, details }`，其中 `error` 是稳定错误码（如 `qualification_inactive`、
`badge_unavailable`、`closure_requirements_missing`、`scope_order_mismatch`、`resident_mismatch`）。

网页控制台 `GET /` 是同一套 API 的三角色界面。

## 查询入口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/health` | 服务健康、状态版本 `revision`、当前 demo |
| GET | `/api/demo` | 当前装载的演示数据信息与默认 ID |
| GET | `/api/board?at=<ms>` | 调度看板：四桶计数、工单摘要、复核队列、人员上下文、工牌概览 |
| GET | `/api/orders/:orderId?at=<ms>` | 工单完整核对视图（分段、授权、见证、交接、证据、时间线、分桶） |
| GET | `/api/resident/:residentId/verify/:orderId?at=<ms>` | 住户核对档案：一致性检查、人员资质/工牌、时间线、授权验签 |
| GET | `/api/resident/:residentId/orders` | 某住户的全部工单视图 |
| GET | `/api/worker/:workerId/context?at=<ms>` | 维修员：资质时间线、工牌/密钥状态、每单 `canEnter/canContinueWrapup` 与授权逐项检查 |
| GET | `/api/badge/:badgeId/context` | 工牌同步快照（水位 + 该牌全部授权能力） |
| GET | `/api/audit?limit=200` | 追加式审计流 |

## 调度 / 后台写入口

| 方法 | 路径 | 关键 body |
| --- | --- | --- |
| POST | `/api/admin/people` | `{id, role:"worker\|resident_witness\|scheduler", label}` |
| POST | `/api/admin/households` | `{id, residentId, regionCode, address}` |
| POST | `/api/admin/qualifications` | `{id?, workerId, tradeCode, regionCode, validFrom, validTo, status?}` |
| POST | `/api/admin/qualifications/:id/change` | `{status:"active\|suspended\|revoked", at?, reason}` |
| POST | `/api/admin/badges` | `{badgeId, workerId, epoch, keyId?, publicKeyPem?}`；不传公钥则服务端生成密钥对并一次性返回 `provisioning.privateKeyPem` |
| POST | `/api/admin/badges/:badgeId/state` | `{keyStatus:"active\|lost\|revoked", status?, at?, reason}` |
| POST | `/api/orders` | `{orderId, householdId, residentId?, regionCode?, title?, requiredSteps:[{code,label,qualTrade?}], appointment?}` |
| POST | `/api/dispatch` | `{orderId, workerId, badgeId, steps:[...], ttlMinutes?, reason?}` → `{grant}`（Ed25519 签名） |
| POST | `/api/orders/:id/reassign` | `{toWorkerId, badgeId, steps, reason?}` → `{oldGrant, newGrant}` |
| POST | `/api/orders/:id/continue` | `{workerId, actorId?, note?}` 原负责人继续（不换授权） |
| POST | `/api/orders/:id/reschedule-offer` | `{windows:[[startMs,endMs],...], offeredBy?}` |
| POST | `/api/handovers` | `{orderId, fromWorkerId, toWorkerId, residentId, remainingSteps, newBadgeId, note?, proof?}` 原子交接 |
| POST | `/api/evidence/:evidenceId/review` | `{decision:"accept\|reject", reviewerId, note?}` |
| POST | `/api/orders/:id/close` | `{actorId?}`；条件不满足返回 409 `closure_requirements_missing` |

## 住户 / 工牌入口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/api/resident/attest` | 住户见证/同意：`{residentId, orderId, type, workerId?, badgeId?, stepCode?, result?, payload?, proof?}`；`type` 见下 |
| POST | `/api/badge/sync` | `{badgeId}` → `{revision, badge, grants[]}` |
| POST | `/api/badge/events` | `{envelopes:[...], transport?, relayBadgeId?}` → `{results:[{messageId, evidenceId?, status, verdict?, reasons?}]}` |

`type` 取值：`identity_scope_confirm`（通过工牌确认身份与服务范围）、`step_confirm`（动作签收）、
`join_allow`（允许加入本工单，仅限本单）、`routing_consent`（路径同意）、`handover_witness`（交接见证）、
`delivery_witness`（交付结果见证，`result:"confirmed"` 才构成结单条件）、`withdraw_consent`（撤回，可限定 workerId）、
`reschedule_sign`（签署改约，通常配合 offerId/window）、`presence_note`（到场事实）。

## 工牌消息封装（签名核心字段）

```json
{
  "envelopeId": "env-...",          // 本次接收封装，可随重复投递变化
  "messageId": "msg-...",           // 原始设备消息 ID（去重键）
  "deviceId": "badge-S2",
  "keyId": "key-S2",
  "deviceEpoch": 1,                 // 消息产生时的绑定代际
  "sequence": 2,                    // 仅同设备代际内的顺序线索
  "observedAt": 1796348460000,      // 设备观察时间
  "badgeSnapshotRevision": 17,      // 记录时工牌已知的后台状态水位
  "grantId": "G-...",               // 依赖的作用域授权
  "type": "action_recorded",
  "stepCode": "meter_check",
  "orderId": "O",
  "householdId": "HOUSE-O",
  "payload": { "attestationId": "att-o-delivery-A" },
  "signature": "<base64url Ed25519 over canonical(signFields)>"
}
```

签名覆盖 `messageId,deviceId,keyId,deviceEpoch,sequence,observedAt,badgeSnapshotRevision,grantId,type,stepCode,orderId,householdId,payload`
的稳定 JSON（键排序）；`envelopeId` 与 `signature` 不参与签名。回放器 `src/replay/badge-sim.mjs` 已实现
签名、离线队列、冲刷、重复重投与替换中继，可直接作为工牌端参考实现。

## curl 走查（以空服务为例）

```bash
npm start &                                   # :4173
B=http://127.0.0.1:4173

curl -s $B/api/health

curl -s -X POST $B/api/admin/people -H 'content-type: application/json' \
  -d '{"id":"W1","role":"worker","label":"张师傅"}'
curl -s -X POST $B/api/admin/households -H 'content-type: application/json' \
  -d '{"id":"H1","residentId":"R1","regionCode":"RJ-01","address":"某小区1-101"}'
curl -s -X POST $B/api/admin/people -H 'content-type: application/json' \
  -d '{"id":"R1","role":"resident_witness","label":"住户"}'
curl -s -X POST $B/api/admin/qualifications -H 'content-type: application/json' \
  -d '{"workerId":"W1","tradeCode":"safe_close","regionCode":"RJ-01","validFrom":"2026-11-01T00:00:00+08:00","validTo":"2027-11-01T00:00:00+08:00"}'
curl -s -X POST $B/api/admin/badges -H 'content-type: application/json' \
  -d '{"badgeId":"B1","workerId":"W1","epoch":1}'          # 返回 provisioning 私钥（模拟工牌）

curl -s -X POST $B/api/orders -H 'content-type: application/json' \
  -d '{"orderId":"O1","householdId":"H1","residentId":"R1","regionCode":"RJ-01",
       "requiredSteps":[{"code":"start"},{"code":"safe_close","qualTrade":"safe_close"}]}'
curl -s -X POST $B/api/dispatch -H 'content-type: application/json' \
  -d '{"orderId":"O1","workerId":"W1","badgeId":"B1","steps":["start","safe_close"]}'

# 住户确认 / 事件回传 / 交付见证 / 结单的完整签名事件流程见 npm run replay:lifecycle
curl -s $B/api/board
curl -s $B/api/resident/R1/verify/O1
```

> 说明：HTTP 层是本地合成部署的可信入口，住户/调度动作直接经 API 录入；工牌事件通道强制 Ed25519 验签与
> 时间线裁决。生产部署应在 HTTP 前增加认证授权、传输加密与密钥托管，本仓库按任务范围只实现身份、同意与证据逻辑。
