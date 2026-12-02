# 辅助器具服务站

供基层服务站办理器具适配与借用。受理人员登记申请，评估人员录入尺寸和承载需求，库管检查设备，工作人员可以用一笔预约同时锁定器具与试配时段。试配完成后登记交接回单。归还后的器具需通过检查才能再次预约。已发出停用通知的器具在退回后留在维修区，主管解除通知后还需由库管复检。

## 运行

需要 Node.js 22 或更高版本。构建环境用锁文件安装依赖，执行 `npm run build` 后以 `npm start` 启动服务。服务默认只监听 `127.0.0.1:8080`。

- `STATION_STAFF_FILE` 指向部署者提供的 JSON 数组。每项有 `id`、`station`、`role` 和 `token`；同站编号唯一，令牌由部署者安全生成和保管。角色为 `intake`、`assessor`、`stock`、`dispatch`、`supervisor`。
- `STATION_JOURNAL` 指向站点数据文件，默认 `var/station.json`。将文件放在服务账户独占的本地磁盘上。一个数据文件由一个进程持有，运维时应使用一致的文件路径。
- 除 `GET /health` 外，各路径要求 `Authorization: Bearer …`。令牌绑定站点和角色，业务记录按站点隔离。

## 操作

所有写入使用 `POST /commands/<操作名>` 和 JSON 请求体。每个请求携带客户端生成的 `requestId`。同一工作人员以相同编号重试同一请求时收到原回执。带版本号的操作必须使用当前记录版本，冲突时重新读取业务记录。时间统一使用含毫秒的 UTC ISO 格式。创建申请和器具时的内部编号与实际交接回单编号可以分别管理。

| 业务 | 操作 | 主要字段 |
| --- | --- | --- |
| 受理申请 | `openCase` | `id`、`applicant`（`reference`、`contactChannel`、`district`）、`requestedKind`、`priority`、`targetAt` |
| 记录评估 | `assess` | `caseId`、`caseVersion`、`profile`（`kind`、`minWidthMm`、`maxWidthMm`、`loadKg`、`requiredFeatures`）、`evidence` |
| 登记与检查 | `registerAsset`、`inspect` | 登记时提供 `id`、`serial`、`kind`、`widthMm`、`loadKg`、`features`。检查时提供 `assetId`、`assetVersion`、`passed`、`note`。 |
| 开放时段 | `addSlot` | `id`、`specialist`、`kinds`、`startsAt`、`endsAt` |
| 办理预约 | `reserve` | 申请、器具和时段的编号及版本，即 `caseId`、`caseVersion`、`assetId`、`assetVersion`、`slotId`、`slotVersion`。 |
| 试配和交接 | `fit`、`handover` | 试配记录结果 `satisfactory` 和依据 `evidence`；交接记录 `serial`、`dueAt` 和 `receipt`。两者均携带申请编号和版本。 |
| 归还和清点 | `acceptReturn`、`clearReturn` | 归还核对 `serial`，登记 `receipt` 和 `condition`。清点填写 `passed` 和 `note`。 |
| 停用和解除 | `withdrawAsset`、`clearWithdrawal` | `assetId`、`assetVersion`、`notice`、`reason` |
| 修改、转介和释放 | `correctCase`、`redirect`、`release`、`expire`、`cancelFitting` | 携带申请编号和版本。修改填新截止时间、优先级、联系渠道和原因。转介填接收站与原因。取消与释放记录原因。 |
| 闭站区间 | `declareClosure`、`extendClosure` | 闭站填 `id`、`startsAt`、`endsAt`、`reason`；延长填 `closureId`、`closureVersion` 和新的 `endsAt`。区间不得与本站已有闭站重叠，最长 31 天，结束时间须晚于当前时间。 |
| 可达区间与候补登记 | `setReachability`、`joinWaitlist` | 可达区间为 `windows`（或 `reachable`）数组，每项含 `startsAt`、`endsAt`；登记候补填 `id`、`caseId`、`caseVersion`，候补家庭须已有评估。 |
| 改约要约 | `offerReschedule`、`acceptOffer`、`rejectOffer`、`expireOffer`、`sweepDueOffers` | 改约填 `id`、`caseId`、`caseVersion`、`slotId`、`slotVersion`、`deadlineAt`（或 `deadlineMinutes`）；换器具时另填 `assetId`、`assetVersion`。回复填 `offerId`、`offerVersion`、`caseVersion` 和 `decision`（`accept`/`reject`）。`acceptReschedule`、`acceptBackfill`、`rejectReschedule`、`expireRescheduleOffer` 等为同义别名。 |
| 候补递补 | `backfillWaitlist`、`offerBackfill` | `backfillWaitlist` 按“时段优先、队列顺序”实际匹配并一次性发出带期限的递补要约；可填 `limit`、`deadlineAt`/`deadlineMinutes`。`offerBackfill` 用于受理员指定一户和一对资源发出单个递补要约。 |

器具类别为 `walker`、`wheelchair`、`bathing-chair`，优先级为 `routine` 和 `urgent`。本服务保存工作人员提交的适配参数，具体参数由站点人员确定。

## 临时闭站、改约与递补

闭站处理围绕“不批量释放、承诺先落锁、办理后才确认”设计：

1. **录入闭站**：`declareClosure` 提交闭站区间后，系统把区间内尚未试配（申请仍为 `reserved` 且持有预约）的家庭标记为受影响：原预约时段加 `closureId` 标记但仍由该家庭持有，原器具保持 `held` 且 `caseId` 不变，同时按原预约落账顺序写入 `orderSeq`。已登记的试配（`fitting` 状态、`used` 时段）一律不动，记录仍可在申请历史与 `/cases/<id>` 中查询。闭站区间内的时段不能再被 `reserve` 或 `fit` 使用（错误码 `closure_blocked`/`closure_closed`）。
2. **联系与改约**：受理员从 `/desk` 的 `contacts` 看到每户的联系方式、原时段、次序和当前状态。`offerReschedule` 只能选择未来、空闲、评估仍匹配、不与任何闭站重叠且落在家庭登记可达区间内的备用时段；要约一经发出，备用时段变为 `offered` 并挂 `offerId`，若使用新器具则器具同时变为 `held`，在 `deadlineAt` 之前任何其他预约或递补都无法占用这对资源。
3. **期限与作废**：接受/拒绝/过期都以办理当时的记录为准重新校验版本、评估、器具、时段和闭站状态，不采信任何旧预览。`acceptOffer` 成功后申请回到 `reserved`，持有新时段与原器具（或重新确认的器具），原闭站时段置为 `cancelled`，申请写入 `settlement.type = reschedule`。拒绝或 `expireOffer` 释放备用时段（已过开始时间则置 `cancelled`）和要约锁定的器具；`sweepDueOffers` 可一次过期全部到期要约。
4. **器具停用**：改约等待期间原器具被 `withdrawAsset` 停用的，对应待回复要约立即 `voided` 并释放其备用时段；家庭的 `closureId` 与 `orderSeq`/`preservedOrder` 保留，申请回到 `assessed` 且原持有解除，工作台显示 `awaiting-asset`。主管解除停用、库管复检确认可用器具后，受理员可用同一器具或替代器具重新 `offerReschedule`，次序不变。闭站延长会重新扫描扩大后的区间：新覆盖的已确认预约进入同样的受影响流程，被覆盖的待回复要约（含递补要约）作废并释放锁。
5. **候补递补**：`joinWaitlist` 登记后来的候补家庭及其可达区间。`GET /waitlist/plan`（或 `/backfill/preview`）是不落锁的匹配预览；`backfillWaitlist` 用当前真实空闲资源执行同一匹配：按时间排序的每个空档，依次考察队列中（紧急优先、登记次序）尚未占用资源的家庭，要求评估匹配、时段不晚于目标日期、完全落在可达区间且有兼容空闲器具；排在最前的家庭来不了该空档时跳过它继续等可到达的时间，当前空档转给能到达的下一户。同一户在任一时刻最多有一个待回复要约和一个占用名额。批量发出的递补要约同样带明确期限并锁定器具与时段；`acceptBackfill` 后申请转为 `reserved`、候补条目 `fulfilled`、`settlement.type = backfill`。
6. **撞单安全**：所有写入都经单进程日志串行提交，要约锁是真实记录状态（`offered` 时段、`held` 锁定器具、`pending` 要约指针），并在每次提交后由链接校验保证“要约—资源—申请—候补”一致。候补回复与闭站延长或改约接受并发时，先提交者占用资源，后提交者收到 `offer_state`/`stale_version`/`closure_blocked` 等冲突，不会出现两份承诺占同一套资源。

## 查询与检查

`/desk` 按角色给出待办，`/cases/<id>` 查看申请，`/cases/<id>/plans` 查看适配候选，`/schedule/preview` 用当前库存与时段生成排班预览。预览不占用资源，预约通过写入命令确认。`/stock` 和 `/stock/capacity` 查看器具状态及数量，`/calendar?from=…&until=…` 查看时段，`/exceptions` 查看逾期与待检查记录。`/custody` 按回单追踪交接和归还，`/custody/receipts/<id>` 按编号查询。主管可回查申请或器具记录，以及 `/reports/activity?from=…&until=…` 的办理变化。报表区间左闭右开，当前待办按当前已提交数据计算。

闭站与递补的工作入口：`GET /desk`（受理员/主管）在原有 `items` 之外附带 `closure` 工作台及顶层 `contacts`（联系谁、电话、次序与状态）、`pendingOffers`/`dueOffers`（哪份约待回复或已到期限）、`waitlist`（候补队列与可达区间）、`reopenableSlots`（当前真正可再排的空闲时段）、`settlements`（每份预约最终按 `reschedule` 改约还是 `backfill` 递补办结）和 `closureCounts`。另有 `GET /closures`、`GET /closures/<id>`（含受影响家庭与要约）、`GET /offers?status=pending&kind=reschedule|backfill`、`GET /offers/<id>`、`GET /waitlist`、`GET /waitlist/plan` 与 `GET /closure-desk`。所有闭站/要约/候补记录与既有业务记录一样写入同一日志，关停重开后可完整恢复并通过链接一致性校验。

执行 `npm test` 检查业务边界及冲突处理。完成构建后，`npm run accept` 使用临时站点数据走一遍 HTTP 流程，核对预约、停用、退回以及关停重开后的回执，并演练闭站录入、改约接受与候补递补的完整链路。
