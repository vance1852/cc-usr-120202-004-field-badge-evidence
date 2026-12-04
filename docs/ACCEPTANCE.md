# 验收记录：同一份现场资料，两条办理路径

复现命令（仓库根目录，Node ≥ 20，无第三方依赖）：

```bash
npm test                 # 25/25 通过
npm run replay:handover  # A 26/26、B 30/30 断言通过，进程退出码 0
npm run replay:lifecycle # 23/23 断言通过，进程退出码 0
npm run check            # 既有消息契约资料结构有效
```

回放器直接读取仓库根目录的 `handover-scenario.json`：`before`（两支共用原始来件）与
`commonFollowup`（两支接收的相同请求/补报）只加载一次；每次运行用全新的 `DomainSystem`
与工牌密钥世界执行 `branches[0]`（A）或 `branches[1]`（B），因此两支独立验收、互不污染。
场景整数分钟映射到统一演练时钟基准 `2026-12-04T09:00:00+08:00`，同一分钟内用秒偏移落实
“先登记有效签收，再发生实际动作”的因果顺序。

## 共用的现场事实（两支完全相同）

- 楼栋区域 `BLDG-7`；第一户 `O`（住户 `resident-O`，房屋 `HOUSE-O`），第二户 `P`（住户 `resident-P`，房屋 `HOUSE-P`）。
- 资质（`工种×区域×有效期`，演练窗口内有效）：
  - `S1`（原维修员）：`gas_repair`、`safe_close`；**不具备** `meter_inspect` / `short_inspect`。
  - `S2`（到场新人）：`safe_close`、`meter_inspect`、`short_inspect` —— O 户 33 分计量检查与 P 户短检**只有 S2 具备**所需资质。
- 工牌：`badge-S1-old`（绑定代际 1，密钥 `key-S1-old`，27 分起离线，34 分恢复补传）；`badge-S2`（代际 1，密钥 `key-S2`，在线）。
- 同意与预约：O 户 24 分由住户通过 S1 旧牌确认身份与范围；29 分住户允许 S2 加入 O（`join_allow`，仅限 O）并签署“两路均可”同意；P 户 28 分已确认 S2 在 `[30,31]` 的 1 分钟短检；29 分给出备选窗口 `[36,38]` 的改约邀约（**未签署前原时段仍是承诺**）。
- 旧工牌回报：34 分到达一条 `observedAt=28、eligibleStep=started` 的迟报，以及离线期间积压的 O 户阶段事件。

## 路径 A：保留原维修员 S1 负责到底（26/26 检查通过）

| 工单 | 谁实际办理 | 关键证据与见证 | 是否改期 |
| --- | --- | --- | --- |
| **O（第一户）** | **S1 为负责人并办理**：18 分关键操作（基线，已签收）、24 分开始/身份核验、30 分安全收尾（旧牌离线记录，34 分补传，裁决 `snapshot_lagged_but_valid`）、33:40 收尾见证结束后离开；**S2 仅办理 33:05 的 `meter_check`**（凭 29:45 调度签发的、范围恰为 `["meter_check"]` 的追加授权，资质与住户加入同意齐备） | 24 分开场确认（S1）；30 分收尾签收（S1）；33:15 住户交付回执由 `resident-O` 签署，`present=["S1","S2"]`（契约中的 “resident signed receipt with S1 and S2 present”）；28 分迟报 start 见证归入 S1 旧阶段（第二条 start 分段）；结单摘要同时含 S1 四段与 S2 计量段 | **不改期**。O 原预约 `[24,34]` 保持 confirmed |
| **P（第二户）** | **S2 一人**按原预约办理：30:20 开始、31:05 短检动作 | 31:10 住户交付见证 `att-p-delivery-A`；重复投递的计量/检查消息去重为一份事实 | **不改期**。预约保持 `[30,31]`、历史 0 次；36 分备选时段到场仅登记为到场事实，不产生第二次服务 |

要点：29:35（路由决定前）S2 对 O 没有任何有效授权上下文；29 分 `person-at-door` 只落为 `presence` 事实。
30 分时刻查询 S1 对 O 为 `可继续收尾`（普通断网不中止已确认会话），32 分查询 S2 凭精确追加授权为 `可进入`。
结束时 O、P 均为 `delivered` 并已结单，复核队列清空；跨户探针（用 P 授权操作第三户）与角色错配探针（S1 密钥引用 S2 授权）均被硬拒绝。

## 路径 B：当场见证交接，收尾移交给新人 S2（30/30 检查通过）

| 工单 | 谁实际办理 | 关键证据与见证 | 谁需改期 |
| --- | --- | --- | --- |
| **O（第一户）** | **交接前 S1 旧阶段**：18 分关键操作、24 分开始、28 分迟报 start；29:55 记录交接停手（旧牌，34 分补传，以 `authorityMode=handover_boundary` 采信，关联住户交接见证）。**交接后 S2 接住全部剩余部分**：32:20 安全收尾、33:05 计量检查 | 29:50 `resident-O` 当场签署停手与交接（`handover_witness`，`{old:S1,new:S2}`，剩余范围 `["safe_close","meter_check"]`）；旧授权于 29:50 置 `superseded`，新授权 `G-…` 精确覆盖剩余两步并通过验签；29:51 时刻负责人已是 S2、新授权 active、旧授权不再 active —— **交接生效后本户始终有负责人**；33:15 住户对 O 整体交付签署见证（`present=["S2"]`，`confirmedSteps` 覆盖全部四步）；结单含 1 条交接链与两人分段 | **O 不改期**，当场完成 |
| **P（第二户）** | **S2 按新确认时段办理**：36:20 开始、37:05 短检 | 29:40 住户 `resident-P` 签署 `signed-follow-on-move` 至 `[36,38]`；37:10 交付见证 `att-p-delivery-B`；30–32 原重叠窗口内**零实际办理证据**（30 分到场只记 presence）；36 分到场后实际开始 | **P 需要改期**：因 S2 被 O 交接占用至 33 分，与 P 原承诺 `[30,31]` 重叠；住户签署改约后当前承诺切换为 `[36,38]` 并保留原 `[30,31]` 历史；若住户未签署，原时段仍是承诺（领域单测 `未签署的改约邀约…` 固化该规则） |

交接后安全探针：S1 旧牌在 35 分凭已终止旧授权新录一条 `safe_close`（其同步水位停在 10 分、变更未到达），
裁决为 `pending / late_authority_change`（事实保留、不计完成），经调度复核**驳回**（`review_rejected`）；
O 的有效 `safe_close` 分段始终只有 S2 一条。时间占用断言：P 新约起点 36 晚于 S2 在 O 的最后动作 33:05，无重叠。

## 第二批数据 `fixtures/lifecycle-batch.json`（23/23 检查通过）

另一批人员（赵建 `W-ZHAO`/旧牌 `B-ZHAO-OLD` 代际1、钱锐 `W-QIAN`/`B-QIAN`、替换牌 `B-ZHAO-NEW` 代际2）、
五个房屋与五张工单、49 个脚本步骤，完整覆盖：

- 派发（按步骤精确授权 + 资质/区域校验）；离线开始与关键操作（`m-zhao-start`/`m-zhao-key` 验证有效，重复投递去重）；
- 15 分 `QZ-REPAIR` 资质暂停 → 22 分赵建派新单被拒 `qualification_inactive`；18 分改派 WO-5001 给钱锐（仅 `safe_close`）；
- 19 分林岚撤回对赵建的同意；20 分旧牌离线记录的收尾在 26 分补传 → `pending / late_authority_change`
  （原因含 `grant_superseded_at_observed_time`、`consent_withdrawn_before_event`），WO-5001 一度进入待核；
- 27 分旧牌失联 `keyStatus=lost` → 27:30 向旧牌派单被拒 `badge_unavailable`；28 分资质恢复；29 分替换牌代际2启用；
  30 分替换牌中继补传旧牌 16 分离开事件 `m-zhao-leave-16`，旧密钥验签通过、归档到 WO-5001/赵建，`relayBadgeId=B-ZHAO-NEW`；
- 31 分跨工单陷阱（用 WO-5001 授权操作 WO-5002 的 `short_inspection`）被硬拒绝 `scope_order_mismatch`（并伴随范围/资质/密钥等原因），WO-5002 无赵建分段；
- 34–37 分钱锐凭新授权与林岚重新确认完成 WO-5001 收尾、住户交付见证、后台结单；结单摘要保留赵建开始/关键操作与钱锐收尾三段；
- 39–43 分 WO-5002 由钱锐完成短检、见证、结单（重复消息去重）；
- 44 分赵建凭替换牌 + 恢复资质承接 WO-5003（`entry_allowed`）；45–48 分 WO-5004 钱锐已开始、收尾待做（`wrapup_continuable`）；
- 49–53 分 WO-5005 孙悦确认赵建新牌开始后撤回同意（变更未到新牌水位），52 分离线收尾回传为待核（`evidence_pending`）；
  调度复核驳回该条后退出队列。

最终看板（`sys.board(T(55))` 与 HTTP `/api/board` 一致）：

```
buckets = { entry_allowed:1, wrapup_continuable:1, evidence_pending:1, delivered:2, blocked:0 }
WO-5001 → delivered        负责人 W-QIAN  待核=1（m-zhao-stale-close，保留在复核队列）
WO-5002 → delivered        负责人 W-QIAN  待核=0
WO-5003 → entry_allowed    负责人 W-ZHAO（B-ZHAO-NEW/g2）
WO-5004 → wrapup_continuable 负责人 W-QIAN
WO-5005 → evidence_pending  负责人 W-ZHAO  待核=1（m-zhao-5005-stale-close）
```

## 自动化测试

`test/` 下 25 个用例全部通过：既有契约 3 个、领域规则 8 个（改约承诺、资质边界、跨户隔离、乱序去重、
伪签名/消息冲突、结单双条件与复核采纳、断网收尾、授权验签防篡改）、交接双分支 5 个、第二批 4 个、
HTTP 冒烟 3 个（含真实端口 fetch 全链路与控制台页面）。

机器可读回放报告由 CLI 写入 `reports/handover-acceptance.json` 与 `reports/lifecycle-acceptance.json`
（含每条检查、完整视图与时间线；该目录为运行产物，已加入 `.gitignore`）。
