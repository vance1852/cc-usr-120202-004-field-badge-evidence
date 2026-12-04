# 燃气智能工牌 · 授权、资格、同意与服务见证服务

面向燃气企业维修入户场景的本地 Node.js 服务（**零第三方运行依赖**，Node.js ≥ 20，实测 Node 24）。
它协调四件事：**人员资格**（工种 / 区域 / 有效期与状态时间线）、**工单授权**（精确到工单+房屋+步骤范围+工牌代际的签名能力）、**工牌状态**（绑定代际与密钥 active/lost/revoked）、**住户可核对的服务见证**（身份范围确认、动作签收、交接见证、交付见证、撤回与改约）。

仓库自带两份合成资料与可复现回放：

- `handover-scenario.json` —— 同楼两名维修员、两户工单的**双分支交接验收资料**（共用 `before` + `commonFollowup`，分别回放 A/B 两支）。
- `fixtures/lifecycle-batch.json` —— **另一批**人员、工牌、工单与事件，覆盖派发、离线开始、改派、资格变化、撤回、重复/乱序/替换工牌补传、旧牌失联与结单。
- `fixtures/scenario.json` + `src/scenario-validator.mjs` —— 既有设备消息契约样例与结构校验（`npm run check`）。

全部身份、时间、签名与数值均为本地合成，不连接真实设施、企业账号或外部服务，也不模拟实际燃气操作。

## 快速开始

```bash
npm test                 # 25 个自动化测试（含两支交接验收与第二批生命周期验收）
npm run check            # 校验既有消息契约资料

npm run replay:handover # 回放 handover-scenario.json 的 A/B 两支并逐项验收（退出码反映成败）
npm run replay:lifecycle # 回放第二批数据的完整生命周期并验收四桶
npm run replay:batch -- fixtures/lifecycle-batch.json   # 执行任意同格式批次

npm start                # 启动 HTTP 服务 + 网页控制台（默认 127.0.0.1:4173）
npm run serve:demo -- handover-a   # 带交接A演示数据启动（控制台可直接核对 resident-O / O）
npm run serve:demo:b               # 交接B演示
npm run serve:demo:life            # 第二批演示（看板同时呈现四个分桶）
```

浏览器打开 `http://127.0.0.1:4173/` 即得三个角色入口：**调度看板**（四桶、复核队列、派发、结单）、**住户核验**（一致性检查 + 见证时间线 + 授权验签）、**维修员工牌**（资质/工牌/授权与可进入/可继续收尾判定）。

命令行也可直接使用：

```bash
node src/cli.mjs serve --port 4173 --demo handover-b
node src/cli.mjs replay handover --branch all --json --report reports/handover-acceptance.json
node src/cli.mjs replay lifecycle --json --report reports/lifecycle-acceptance.json
```

## 查询的四个主分桶

`GET /api/board`、网页调度看板与回放报告都使用同一套派生规则，清楚区分：

| 分桶 | 含义 | 典型条件 |
| --- | --- | --- |
| `entry_allowed` 可进入 | 当前存在有效的、精确到本工单/本房屋/本步骤的授权，且资质、工牌代际与密钥状态通过 | 已派发、尚未开始 |
| `wrapup_continuable` 可继续收尾 | 会话已在住户确认下开始，剩余收尾步骤仍有有效授权；**普通网络中断不改变该判定** | 离线作业中、收尾未完成 |
| `evidence_pending` 待核证据 | 有事件因授权/同意/资格的时间线冲突、迟到变更、消息冲突等进入复核队列；事实永久保留但暂不计完成 | 旧授权迟到、撤回未达工牌等 |
| `delivered` 已经交付 | 全部要求步骤有**已验证**动作证据，且有住户对交付结果的确认见证（可结单/已结单） | 证据+见证齐备 |

另有 `blocked`（异常/无有效授权）兜底态；待核证据在工单视图与全局复核队列中透明展示。

## 关键业务规则（实现要点）

1. **派单 ≠ 可服务**。`POST /api/dispatch` 签发的是 Ed25519 签名的作用域能力，绑定 `orderId + householdId + scopeSteps + workerId + badgeId + bindingGeneration + keyId`；签发前校验每个步骤所需工种在查询时刻的 `工种×区域×有效期×状态` 资质，以及工牌密钥状态。工牌侧用内置后台公钥独立验签（`BadgeSim.verifyGrantOnDevice`）。
2. **授权不跨户、不跨单、不跨范围**。同一小区/楼栋的到场或既往许可不能扩展到另一住户；事件引用的授权与工单/房屋/步骤/人/牌任一不匹配即硬拒绝并留审计。
3. **时间线与“设备当时能验证的事实”**。每个状态变更（资质、授权、同意、工牌密钥、交接、改约）都有后台生效时间与全局版本；工牌事件携带 `observedAt`、`sequence`、`badgeSnapshotRevision`（同步水位）。裁决同时看权威时间线与设备可知性：
   - 观察时刻权威链全部成立 → `verified`（水位滞后但无不利变更时标记 `snapshot_lagged_but_valid`，断网收尾不被中止）；
   - 权威链有瑕疵且变更尚未到达工牌 → 事实保留为 `pending / late_authority_change`，进待核队列；
   - 硬边界/签名问题 → `rejected`；
   - 调度复核 `accept` 后证据才计入步骤，`reject` 永不计入。
4. **重复、乱序、替换补传**。以 `messageId` + 签名核心指纹去重（同 `messageId` 不同内容判冲突待核）；批次按观察时间/序号归并；替换工牌中继的旧消息仍用旧密钥验签，记录 `relayBadgeId`，旧牌丢失（`keyStatus=lost`）后不能签发新授权，但旧证据始终可归档。
5. **完成与结单双条件**。工单所需每个步骤都有已验证且带现场确认的分段，且存在住户 `delivery_witness(confirmed)`；`POST /api/orders/:id/close` 只从证据与见证生成结单摘要（谁、在哪个 grant 下、做了哪个步骤、何时、由谁见证），没有任何“直接标记完成”的通道。
6. **交接原子性与改约承诺**。`POST /api/handovers`（或回放中的 `recordHandover`）在住户交接见证下：登记见证 → 旧授权于生效时刻 `superseded`（旧分段证据保留，交接停手事件以 `handover_boundary` 采信）→ 向新人签发剩余范围的新授权（重新过资质校验）→ 切换负责人，不存在无人负责窗口。改约邀约（offer）不改变当前承诺；只有住户签署 `reschedule_sign` 且窗口在邀约内，预约才切换并保留历史。

## 两类验收场景的结论（详见 `docs/ACCEPTANCE.md`）

使用**同一份** `handover-scenario.json` 的现场资质、同意与旧工牌回报，每次运行构建全新世界：

- **路径 A（保留原维修员 S1）**：O 户由 S1 办理开始/关键操作/安全收尾并待至见证结束后离开；S2 凭调度在 29 分签发的、**仅限 `meter_check`** 的追加授权，在完成 P 户 30–31 原预约短检后，于 32–33 分为 O 户做仅其具备资质的计量检查；33 分住户在 **S1、S2 均在场**时签署最终交付回执，两人分段与见证分别入单。P 户按原 [30,31] 承诺由 S2 办理并见证，**两户均无需改期**；34 分旧工牌迟报（observedAt=28 的 started 见证与离线收尾/离开批次）归入 S1 旧阶段。
- **路径 B（当场见证交接给 S2）**：29 分住户签署 O 户停手交接（S1→S2，剩余 `safe_close+meter_check`），旧授权同刻终止、新授权精确覆盖剩余范围，O 户负责人即时切换；S1 的交接停手经旧牌 34 分补传作为边界证据归档，S2 于 32–33 完成收尾与计量并获交付见证。因 S2 被 O 交接占用至 33 分、与 P 户原 [30,31] 重叠，**P 户需改期**：住户 29 分签署改约至备选 [36,38]（未签署前原时段仍是承诺），P 于 36–37 按新时段由 S2 实际办理并见证；30 分旧时段到场只记为到场事实，不产生第二次服务。

两支分别有 26/26、30/30 项断言通过；第二批生命周期 23/23 通过，最终看板恰好呈现 `WO-5003 可进入 / WO-5004 可继续收尾 / WO-5005 待核证据 / WO-5001·WO-5002 已经交付`。

## 三类角色入口

- **调度人员**：网页“调度看板”页；API 见 `docs/API.md` 的调度段（看板、派发、改派、资质变更、工牌状态、交接、复核、结单）。
- **维修人员/工牌**：网页“维修员工牌”页查看资质、工牌代际/密钥与每单 `canEnter/canContinueWrapup`；工牌侧用 `POST /api/badge/sync` 拉授权水位、`POST /api/badge/events` 回传签名事件；本地用 `src/replay/badge-sim.mjs` 的 `BadgeSim` 做离线记录、队列冲刷、重复投递与替换中继。
- **住户**：网页“住户核验”页输入住户 ID + 工单 ID；`GET /api/resident/:rid/verify/:oid` 返回一致性检查、人员资质与工牌状态、分段时间线、授权验签、见证/交接记录与待核项；住户动作经 `POST /api/resident/attest` 录入（可带 Ed25519 见证签名）。

## 目录结构

```
src/
  core/
    canonical.mjs      稳定序列化/指纹
    crypto-kit.mjs     Ed25519 签名验签（Node 内置）
    clock.mjs          真实时钟 / 演练分钟时钟
    model.mjs          常量与 DomainError
    system.mjs         DomainSystem：全部用例、裁决、视图、看板、结单
  server/
    server.mjs         零依赖 HTTP 路由与 JSON API
    console.html       三角色网页控制台
    index.mjs          服务启动入口（含 --demo）
  replay/
    badge-sim.mjs              本地工牌模拟器（密钥/离线队列/重放/中继）
    handover-runner.mjs        handover-scenario.json 双分支解释与验收
    batch-runner.mjs           声明式批次解释器（可复用）
    lifecycle-runner.mjs       第二批数据生命周期验收
  cli.mjs               统一命令行
fixtures/
  scenario.json             既有消息契约样例
  lifecycle-batch.json      另一批人员/工牌/工单/事件（声明式脚本）
handover-scenario.json      交接双分支合成资料（仓库既有）
test/                       node:test：契约、领域规则、双分支、第二批、HTTP 冒烟
docs/API.md                 接口目录与 curl 示例
docs/ACCEPTANCE.md          验收记录与两路径对照
reports/                    回放 JSON 报告（运行时生成，已 gitignore）
```

## 接入另一批数据

复制 `fixtures/lifecycle-batch.json`，按同一 schema 填写 `people / households / qualifications / badges / orders / script`
（步骤词汇见 `src/replay/batch-runner.mjs`：`dispatch`、`dispatch-expect-error`、`reassign`、`qual-change`、`badge-state`、`badge-sync`、`attest`、`badge-record/send/flush/redeliver`、`relay`、`close`、`review` 等），然后：

```bash
node src/cli.mjs replay batch your-batch.json
# 或在代码中 import { runBatch } from "./src/replay/batch-runner.mjs"
```

也可以直接对运行中的服务逐接口录入（`POST /api/admin/people` → 资质 → 工牌 → 工单 → 派发 → 住户见证 → `/api/badge/events` → 结单）。
