# Admin 新装与验收

适用于新建模板。业务库负责账号、权限、权益和点数，渠道凭据负责收款，PostHog 只提供行为样本。新项目可以先使用反馈、账号、设置和审计，再按渠道开通报表。本文只覆盖空库安装，不提供旧库迁移、历史回填、身份重绑或旧报表兼容。设计依据见[整体方案](./admin-plan.zh-CN.md)。

## 1. 启动与授权

按 [README](../README.zh-CN.md) 配置本地开发环境。首次使用全新的空库执行 `bun run db:migrate`，再执行一次应无重复业务数据。启动后注册并验证邮箱，执行 `bun run admin:lookup you@example.com`，把账号 ID 填入 API 的 `ADMIN_USER_IDS`，重启服务后进入 `/admin`。正式部署用独立生产库及渠道账号。普通用户访问管理路由会返回产品，未登录的用户登录后返回授权页面。

沿用 Web 的 Base UI、TanStack Router 和 Better Auth。参考 [Shadcn Admin](https://github.com/satnaing/shadcn-admin) 的侧栏、移动抽屉与命令面板。Ctrl/⌘ + K 可以找获准访问的页面，提交精确账号、邮箱、开关键或授权交易号。自由文本走 POST。可分享的日期、币种、渠道、页码和反馈 UUID 保留在 URL。

| 身份 | 首屏 | 可操作范围 |
| --- | --- | --- |
| Support | Feedback | 反馈处理、用户与会话摘要、裁剪后的审计、只读设置和开关 |
| Operator | Operations | 在客服能力上增加普通账号的封禁、解封与撤销会话，以及运行设置和开关管理 |
| Admin、初始管理员 | Overview | 授权报表、财务查找、用户管理、Apple 诊断、产品页和当前页导出 |

以[权限定义](../packages/auth/src/admin-access-control.ts)与[目标校验](../packages/auth/src/admin.ts)为准。只有普通账号能作为代登目标，后台阻止自删、自我改权和对初始管理员执行受保护操作。代登时可随时退出，禁止进入后台、管理付款、发起付费运行或删号。管理员赠权单列，Apple 和 Stripe 订阅分别计份，双订阅只给一份有效 Pro 权益。已验证的 Apple Production 有效期覆盖 Web 访问和使用限制，Apple 与管理员身份本身不发 Stripe 月度点数。

## 2. 销售与订阅

在 `/admin/revenue` 选择 7、30、90 天或最多 90 天的已结束自然日。默认以太平洋时间最后一个共同核对日为截止日。自定义日期固定。销售按客户支付币种分开，净销售额等于正额收款减生效退款加退款撤销。争议败诉单列。税费按渠道提供的客户金额保留。未做汇率换算、手续费扣减或收入确认。

- 当天 Stripe 动态仅在预设期间单列。今日金额不进入已结束日期的合计。
- 缺报或迟到交易只显示可观测分项，隐藏未完整期间的合计。上期也完整才显示同等天数的净额变化。只有渠道对完账才可确认零值。
- 点击日图或展开数据表进入同范围交易。Stripe 关联收款或退款凭据。Apple 保留文件摘要、批次、行号和可用的原购买日，不从匿名行反推个人。
- `/admin/subscriptions` 是当前状态快照。渠道历史不足时不推算历史订阅变化、MRR、结算到账或毛利。

### Stripe

按[订阅手册](./subscriptions.zh-CN.md)设置 Checkout、价格、签名密钥和 Billing Portal。建议用 `STRIPE_REPORT_ACCOUNT_ID=acct_…` 固定账号。本模板仅汇总当前 Stripe 账号的 live 数据，不处理 Connect 子账号。启用点包还需 `PREPAID_TEXT_CATALOG` 与独立的 `PREPAID_STRIPE_WEBHOOK_SECRET`。

向订阅 webhook 订阅现有生命周期事件及 `invoice.paid`、`charge.succeeded`、`charge.captured`、`charge.refunded`、`refund.created`、`refund.updated`、`refund.failed`、`charge.dispute.closed`。点包仍走原有验签与履约路径。报表实时采集可以失败，次日作业能补核余额流水、收款、退款、发票关联与争议。报表作业不重放付款或发点。验收时将[余额流水](https://docs.stripe.com/api/balance_transactions/list)关联到原始支付，核查[客户实付币种](https://docs.stripe.com/payments/currencies/localize-prices/adaptive-pricing)和[退款状态](https://docs.stripe.com/refunds#handle-failed-refunds)。未知分类、无法证明的金额和争议重叠均留待核查。

### Apple

先在 [Apple 应用配置](../packages/env/src/apple-application.ts) 替换模板的 Bundle ID、App Apple ID、订阅组和商品，再按 [App Store 订阅手册](./app-store-subscriptions.zh-CN.md) 开启 Production。签名交易提供权益与可证明的账号归属。实际销售只来自 [Subscriber Report 1_3](https://developer.apple.com/help/app-store-connect/reference/reporting/subscriber-report/)，两条链路不相加。

| 参数 | 放置位置与内容 |
| --- | --- |
| `APPLE_REPORT_VENDOR` | API 与导入作业使用同一数字 Vendor Number |
| `APPLE_REPORT_PRODUCTS` | API 与导入作业使用同一 JSON，如 `{"123456789":"pro.monthly","123456790":"pro.yearly"}`。键是 Subscription Apple ID，值是配置过的 StoreKit 商品 |
| `APPLE_REPORT_ISSUER_ID`、`APPLE_REPORT_KEY_ID`、`APPLE_REPORT_PRIVATE_KEY_BASE64` | 仅自动下载作业使用有报表访问权限的 App Store Connect 密钥。手动导入不需要这些值。不要复用登录或内购私钥 |

下载参数为 `SUBSCRIBER / DETAILED / DAILY / 1_3`。使用下载文件的 [Pacific 日期](https://developer.apple.com/help/app-store-connect/measure-app-performance/download-and-view-reports/)。对没有出报的日期保留缺口，[Apple 的出报条件](https://developer.apple.com/help/app-store-connect/reference/reporting/sales-and-trends-reports-availability/)可能导致合法无报，不能自行填零。零价试用不增加销售，负价退款和正价退款撤销按事件日处理。不支持的单位数、未映射商品或其他日期会拒绝整批。

### 每日核对

在仓库根目录运行。进程需要 API 所需环境变量、`NODE_ENV=production` 和 `DEPLOY_STAGE=production`，并连接对应的新项目数据库。下方日期和路径仅示例。Apple 两条命令任选一种。

```sh
bun run admin:report stripe 2026-12-10
bun run admin:report apple 2026-12-10 /secure/Subscriber_12345678_20261210.txt.gz
bun run admin:report apple 2026-12-10
```

由接入方在原有作业系统安排已结束销售日的核对和最近日期重核。仓库不会安装计划任务。相同文件或同一组已核对的交易可重复运行。Apple 修正文件原子替换当前批次。Stripe 逐笔核对金额、币种、渠道和时间，迟到交易会重开当天核对。来源不可达、凭据错误、分类不完整时检查退出码和 Operations 的近七天缺报。核对该日所有收款与退款后再次运行对应日期。不要把销售文件、凭据或带标识的原始日志提交到仓库。

## 3. PostHog

只接入现有 PostHog。浏览器沿用[地区同意、GPC 和 DNT](./analytics.zh-CN.md)，后台、员工身份与代登暂停产品埋点。服务端注册和已确认付款事件使用独立的业务事件策略，接入前需核对用途、同意要求、保留周期、项目区域和原始 IP 丢弃设置。邮箱、正文、搜索词、订单号和原始错误不属于事件属性。

1. 将同一生产项目 token 配到 Web 构建变量 `VITE_POSTHOG_PROJECT_TOKEN` 和 API 变量 `POSTHOG_PROJECT_TOKEN`。浏览器使用代理，API 直连对应的 ingestion 主机。核对 [PostHog 主机](../packages/env/src/posthog-hosts.ts) 与项目区域。模板默认可关闭。产品明确要求分析时，将 `posthog` 加入 `REQUIRED_INTEGRATIONS`。
2. 在专用生产项目用 UTC 创建名为 `admin_growth_v1` 的 [SQL Endpoint](https://posthog.com/docs/endpoints)，粘贴 [Notes 查询](../packages/product/analytics/admin_growth_v1.sql)。在 PostHog 定义 [变量](https://posthog.com/docs/endpoints/variables) `from_day`、`to_day`、`core_event` 为 Text，`definition` 为 Number。用已有完整观测期的 `YYYY-MM-DD` 日期、`note_created` 和 `1` 试跑，逐项与事件样本核对。结果列顺序以[服务端校验](../packages/api/src/posthog-aggregates.ts)为准。
3. API 使用仅有 `endpoint:read` 的 `POSTHOG_ENDPOINT_API_KEY` 和数字 `POSTHOG_ENDPOINT_PROJECT_ID`。不向 Web 下发密钥，不开放任意 SQL。查询超时 5 秒，成功结果至多缓存 60 秒。关闭、错配、未成熟、过期和请求失败各有状态。项目不可用时本地注册和财务读数仍可用。
4. 删除另配 `POSTHOG_PERSONAL_API_KEY`、`POSTHOG_PROJECT_ID`，同一项目，独立的 person 读写权限。[Persons API](https://posthog.com/docs/api/persons) 的排队响应只表示请求受理。核验见下节。

注册和邮箱验证来自本地创建事实。首付按完整注册批次，在创建后 168 小时内按账号去重。自定义范围只取已成熟部分，预设在新增账号之外列出最近成熟批次及其日期。Apple 日报没有完整身份映射时仅给出可归属的观测人数，隐藏全量首付率。PostHog 里的同商品、同渠道后续支付只是时间关联，不证明这一笔 Checkout 导致了付款。

Notes 的核心动作版本由 [产品契约](../packages/product/src/notes.ts) 注册，正常保存和助手确认保存成功均计入。首次激活按自助注册当时允许采集且可关联的 Web 样本计算，当前仅邮箱注册具备这项证据。成功时间必须早于注册后 24 小时。活跃按完成动作的用户去重，留存看首次动作后第 1、7、30 个 UTC 自然日。查询按保留期内首次动作和首个可观测引荐来源分组，流量来源为有限集合，未识别的单列。未接入 iOS 付费墙与购买意图时不生成原生漏斗。

查询以首个浏览日之后、最后一个浏览日之前的日期作为保守观测边界。它无法证明中间没有掉数。上线前校对项目时区、保留期、迟到事件和追踪中断。更换产品时成组修改产品核心动作、浏览器白名单、端点的固定事件与版本、SQL 样例和测试，避免跨定义拼接。

## 4. 运营与恢复

- **集成状态**　Operations 以 UTC 显示当前生产范围内最近一次 Stripe 对账、点包入账、Apple 通知处理和销售报表导入的成功时间。报表只取已结束销售日的有效批次。无可核验证据时显示未知。邮件、登录、对象存储、模型和 PostHog 配置只表示已提供参数，连通性需在接入环境核验。
- **反馈**　从通知邮件打开详情，登录后可处理、重开、查看该条审计并返回原筛选。匿名反馈保持匿名。截图走短时签名访问。
- **功能开关**　在 Features 创建 `notes.create` 布尔开关，启用值 true，关闭值 false。未创建时默认允许创建。关闭或归档后，网页、助手保存和 REST 都拒绝新写入，历史笔记仍可读。归档期间不可启用或回滚，恢复后保持关闭。模拟器只求值，真实页面及服务端保存时复查。版本冲突保留草稿，先查看差异再决定是否用完整草稿替换新版本。回滚产生新版本。
- **点包**　[首次 Checkout 可以没有 Customer](https://docs.stripe.com/api/checkout/sessions/create)。按已确认的线上 PaymentIntent、订单金额、币种和客户一致性核验。核实 Stripe paid 后先记首次确认时间，再检查退款、争议和发点。超过 15 分钟未发点进入待办。支付状态轮询超时另列。使用订单号查原记录，继续由原履约机制处理。
- **删号**　提交本地硬删除和最小待办后，分别请求银行卡期末停续、助手清理与 PostHog 删除。自助及后台响应返回 `scheduled` 和 `unconfirmed` 数量，Apple 订阅仍由用户管理。迟到的 Checkout 仅在短期删除证据、客户、原归属、环境和远端订阅吻合时逐单停续。详见[删号契约](./account-deletion.zh-CN.md)。
- **每日清理复核**　由接入方执行 `bun run admin:review-cleanup`。命令只读远端状态并更新本地待办，不发起新的远端删除、停续或收费。PostHog 至少等待 24 小时，核对 [删除状态](https://posthog.com/docs/privacy/data-storage#checking-deletion-status) 的 UUID、请求时间、完成时间和身份未重建。成功即清除直接引用，已完成记录保留 30 天。未完成任务到期清除敏感引用并标记 expired，仍需人工确认。定期运行才会执行清理。
- **异常处置**　由受限运维人员核实对应渠道或助手清理结果。不要凭任务过期、日志消失或接口 202 判断已完成。核验命令输出只有计数，失败或新过期会返回非零退出码。审核人员在发版前另行配置业务审计和财务凭据保留期。

## 5. 验收范围

空库初始化后运行 `bun run check-types`、`bun run test` 和 `bun run openapi:check`。将 `TEST_POSTGRES_URL` 指向可丢弃的本地 PostgreSQL 实例，执行 `bun run test:postgres`。[脚本](../scripts/test-postgres.ts)会删除并重建指定测试库。`bun run e2e` 使用隔离数据库、Mailpit、对象存储、模型替身和浏览器，验证登录、授权、审计、断链、焦点、移动端、图表下钻与 Notes 开关。图表示例只在测试浏览器拦截已授权响应，应用不会填入样例销售。

可用 Docker 运行 `bun test ./packages/product/analytics/admin-growth.test.ts`，本地 ClickHouse 只验证合成样本和聚合逻辑。接入方还需验证 PostHog 项目解析与真实事件、Apple 下载权限及文件、Stripe 账户与渠道对账、订阅取消结果及真实删除回执。没有这些凭据时不得把模板验收写成生产验收。

### 2026-12-12 新装模板复验记录

| 验收项 | 本地结果 |
| --- | --- |
| 构建与契约 | 生产构建、平台边界、工程不变量、11 项类型检查任务、脚本类型检查、OpenAPI 校验通过。Knip 无阻断，仍有未使用导出提示。构建保留大分块和 WebAssembly 回退提示 |
| 离线测试 | `bun run test` 通过 505 项，失败 0 项。默认跳过 91 项环境相关用例，数据库测试另跑。真实 R2 桶未访问 |
| [数据库与恢复](../packages/db/src/restore-readiness.integration.test.ts) | 14 组专用 PostgreSQL 测试通过。依次隐藏 [47 个必需字段](../packages/db/src/admin-readiness.ts)，API 返回 503，恢复 SQL 不出具回执。字段恢复后服务重新就绪 |
| 备份恢复 | 在一次性 PostgreSQL 18 空库生成合成账号、注册、点包、清理待办和 Apple 报表，用 `pg_dump` 和 `pg_restore` 在另一空库恢复。账号与待办计数、账本与报表校验值一致，重新执行迁移、发点和导入均未产生重复 |
| [浏览器](../test/e2e/admin.ts) | 20 项通过，缺测试密钥跳过 1 项真实 Stripe Checkout。验证反馈邮件直达、权限切换、键盘焦点、可访问性、图表下钻、增长读取失败后重试及开关冲突。合成样本销售 639.00、退款 56.00、撤销 4.00、净额 587.00 USD，负净额日可下钻 |
| [交易与履约](../packages/api/src/admin-reporting.integration.test.ts) | 无客户编号的首笔点包可对账，编号冲突保留缺口。连续失败和重放不会推迟已收款未发点告警，恢复后只发一次。在一次性副本运行两次 Apple 导入命令，第二次批次不变，始终只有一笔 14.99 USD |
| [增长查询](../packages/product/analytics/admin-growth.test.ts) | 本地 ClickHouse 合成事件通过 33 个断言，核对观测边界、版本、激活、留存、来源和同套餐付款 |
| 独立审核 | 两名 AI 审核者分别复查工程标准与产品规格，均为 9.6/10，当前模板范围未解决发现各 0 项。未接受外部人工认证 |

日常运营使用真实数据前，按上文逐项验证所选渠道。首期以只读查账和异常定位为主。单笔退款、补发、权益转移、批量改权和历史迁移不在此次交付范围。
