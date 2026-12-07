# 冬日市集联营台

多家柜台共同参加市集，商品按进货批次售卖，饮品随单发放循环杯。顾客在原店取货，可以在本站活动内的其他归还站退杯。经营方、退杯点和洗消站各自记录实物和收退凭证，主管在闭场时检查未完成的订单、杯具、召回、押金和经营款。

## 启动

使用 Node.js 22.16 以上的 22.x 版本。依赖随锁定文件准备。执行 `npm run build` 编译，`npm test` 检查正常办理和失败回滚，`npm run acceptance` 演练从开市收款、重启、异站退杯到清算闭场的业务过程。

运行前设置 `MARKET_ACCOUNTS` 指向仓库外的账号设置文件，`MARKET_DATABASE` 指向独立的 SQLite 文件，执行 `node dist/src/main.js`。服务默认监听 `127.0.0.1:8080`，可设置 `HOST` 和 `PORT`。由部署环境的 HTTPS 入口提供远程访问。

账号设置为 JSON 数组。每项含 `key` 和 `actor`。键使用 32 至 128 位随机字母、数字、连字符或下划线，通过授权请求头 `Bearer` 提交。身份对象包括 `id`、`role` 和 `scope`。角色 `manager` 的范围为 `all`；`vendor`、`return-desk`、`wash-desk` 分别绑定本站与登记的经办人。所有金额以分为单位，时间使用 Unix 纪元分钟。

## 办理

向 `POST /v1/commands` 发送 `id`、`action` 和 `data`。办理单号在数据库内唯一。重送原身份、操作和参数时返回第一次成功的回执。因状态冲突而失败的操作不占用单号。回执内的版本可用于下次修改。请求身份和业务时刻由服务取得。系统记录商户提供的收退凭证，不向外部资金渠道发请求。

| 办理 | 参数 |
| --- | --- |
| `create-market` | `marketId, name, starts, ends` |
| `add-station` | `stationId, marketId, name, kind, operator`，种类为 `vendor`、`return`、`wash` |
| `add-plan` | `planId, marketId, kind, deposit, graceMinutes, washLimit` |
| `market-rate` | `marketId, commissionBps`，开市后费率冻结 |
| `open-market`、`close-market` | `marketId` |
| `register-cups` | `stationId, kind, cupIds` |
| `start-transfer` | `transferId, source, target, cupIds` |
| `receive-transfer` | `transferId, revision, cupIds`，实收清单必须吻合 |
| `cancel-transfer` | `transferId, revision, reason` |
| `relocate-inventory` | `cupId, stationId, revision, reason, verifiedCycles` |
| `issue-cup` | `loanId, stationId, cupId, customerRef, paymentId, paymentRef` |
| `return-cup` | `loanId, revision, cupId, stationId, customerRef, refundId, refundRef` |
| `forfeit-loan` | `loanId, revision, paymentId, reference, reason` |
| `start-wash` | `batchId, stationId, cupIds` |
| `finish-wash` | `batchId, revision, outcomes`，每项含 `cupId`、`result`，隔离时附 `reason` |
| `isolate-cup` | `incidentId, cupId, revision, reason` |
| `resolve-incident` | `incidentId, revision, outcome`，选择 `repair` 或 `retire` |
| `add-product` | `productId, stationId, name, cents, cupKind`，无配套杯时用 `null` |
| `set-product` | `productId, revision, cents, active` |
| `receive-lot` | `lotId, productId, quantity, expiresAt` |
| `withdraw-lot` | `lotId, revision, quantity, reason` |
| `pay-order` | `orderId, stationId, customerRef, saleRef, paidCents, lines, cups`。商品行含 `productId, revision, quantity`，杯具行含 `cupId, loanId, paymentId, paymentRef` |
| `collect-order` | `orderId, revision, customerRef` |
| `cancel-order` | `orderId, revision, refundRef, reason` |
| `pay-combo` | `comboId, stationId, customerRef, saleRef, paidCents, lines`。两个不同柜台联卖一份套餐；每行含 `productId, revision, quantity, cups`，发杯行的杯具附 `cupId, loanId, paymentId, paymentRef, stationId` |
| `collect-combo-line` | `comboId, lineId, revision, stationId, customerRef`，柜台只能核销本行 |
| `replace-combo-line` | `comboId, lineId, revision, stationId, customerRef, productId, productRevision, consent, reason` |
| `refund-combo-line` | `comboId, lineId, revision, stationId, customerRef, quantity, refundRef, reason`，`quantity` 省略即退清未取部分 |
| `recall-lot`、`acknowledge-contact`、`close-recall` | 分别需要 `recallId, lotId, revision, reason`，`recallId, revision, orderId, note` 及 `recallId, revision` |
| `sign-closing` | `closingId, stationId, from, until, counted, expectedPayments` |
| `issue-merchant-bill` | `billId, stationId, from, until, references, expectedPayable` |

已有库存优先分配最早到期的批次。售卖时冻结成交价格与来源批次，随单出杯和押金与商品一同成功或回滚。尚未取货的订单只有在所有批次有效、配套杯仍在借时才可交货。取消订单前先结清杯具押金。退回过期或召回来源的商品数量留在撤下账中。已取货的召回单需要登记联络，未取货的受影响订单须先取消。

联营套餐由两个不同柜台共同履约。`pay-combo` 在同一写事务内先只读核对两边商品、有效批次库存和发杯柜台的干净杯具，任一柜台无法兑现则整单回滚，不收整单款也不留半个未承诺套餐。成交时按清单价用最大余数法把套餐优惠价精确分摊到每个商品单位（金额为正整数且总和等于套餐价），各柜台的份额、来源批次与单位金额一并冻结，之后不随当天单买价变化。每个柜台只能凭顾客凭证核销、换货或退款本行，不能替其他独立柜台办理。热饮已取而面包批次到期时，可在顾客同意且柜台确认有效批次后用原柜台替代品换货（沿用成交分摊、不另收款），或只退未取部分，退款按成交时该单位的固定份额冲回本方。商品退款不结束杯具借用，已拿走的杯仍可在原归还站退押。跨账期退款只在实际发生期冲回该柜台自己的份额并可形成负结算，不重写另一柜台的账单，也不重复扣减优惠。

归还时核对顾客凭证和杯号，退款归现场办理站。逾期由主管凭依据结清，押金没收计入责任完结但不重复记现金。杯具归还后需完成调拨、洗消和实物验收才回到可售库存。通过洗消却达到循环上限的杯具也进入隔离。

押金按实际收退站结账，商品款按经营方结算。签发前确认流水清单和区间。计算佣金时按结算区间内商品款净额取整，退款可以形成负数。查询时间窗口使用左闭右开。

## 查询

`GET /health` 检查服务连通性，业务接口需要有效身份。

- `/v1/stations/{id}/inventory`、`/products`、`/pickup` 查看本站实物、商品批次与取货。
- 同一站点下的 `/transfers?pending=true`、`/wash` 和 `/recalls` 查询调拨、洗消和召回。
- 同一站点下的 `/closing?from=0&until=120`、`/preview-bill?from=0&until=120` 和 `/bills` 查询收退对账与经营方账单。
- `/v1/orders/{id}/receipt?customer=编号` 和 `/v1/loans/{id}/status?customer=编号` 查看成交及押金。
- `/v1/combos/{id}/receipt?customer=编号` 查看套餐各行的待取、已取、已退份额与配套杯借用状态；取货台的 `/pickup` 另含 `comboLines` 待办。
- `/v1/markets/{id}/overview`、`/handover`、`/overdue`、`/cash`、`/check-sales`、`/reconcile` 查看主管工作台。
- 同一市集下的 `/sales?from=0&until=120` 和 `/flows?from=0&until=120&width=30` 可按期间统计。
- `/v1/cups/{id}/timeline?from=0&until=120`、`/v1/lots/{id}/timeline` 及 `/v1/journal?after=0&limit=50` 提供原实物路径、交易和办理记录。

服务层将业务处理放在同一写事务中。商品目录、库存、销售、履约和收退签账各自对业务状态拥有独立的判断。
