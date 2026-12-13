# Admin 整体方案复审记录

> **2026-12-12 · 实施前的设计审核快照。** 本文中的旧库升级问题保留供接入方参考，已从新装模板验收范围移除。当前实现见[新装与验收](./admin-implementation.zh-CN.md)。

[整体方案](./admin-plan.zh-CN.md)是唯一设计稿。本页保留评审依据和验收结果，不另行定义指标。

复审覆盖 `ce204aa`、相对 `6eac8ca` 的五个提交及当日工作区中与 Admin 有关的未提交和新增源码。两名独立 AI 审核者分别检查工程标准和产品规格，先审旧稿，再复核合并稿。外部依据取自供应商官方文档、OWASP、W3C 和独立产品的公开计算规则。没有向外部机构提交私有代码，也没有取得第三方人工签字或生产认证。

| 终审维度 | 独立评分，每项满分 2 分 | 终审后的文字修订 |
| --- | --- | --- |
| 工程设计 9.6/10 | 权限与身份 1.9、生命周期 2、边界与故障 2、验收 1.8、证据 1.9 | 后台排除所有代登会话，Support 不具备代登权限。首次完成核心动作也参与当日活跃去重 |
| 产品设计 9.6/10 | 产品适用 2、营收 1.9、增长 1.9、工作流 1.9、验收 1.9 | 明确首次激活和回访的关系。无退款时争议败诉仍按实际损失单列 |

评分只评价方案质量。当前阻断项是存量升级失败，恢复探针还需覆盖必需的表和列。渠道实际数据尚未验收。

## 工程标准审核（Standards）

| 编号 | 实现证据与风险 | 已写入方案的处理要求 |
| --- | --- | --- |
| S1 · 存量升级阻断 | [迁移清单](../packages/db/src/migrations/meta/_journal.json#L5)把原六条迁移换成时间更晚的两条。原库执行[迁移入口](../packages/db/scripts/migrate-production.ts#L16)所用的迁移器后，在[重建已有表](../packages/db/src/migrations/0000_platform_baseline.sql#L18)处报 `42P07`。空库测试未暴露这一问题 | 对已部署的库保留原历史并追加兼容迁移，单独验证新装、原库升级及备份恢复。若只允许全新安装，应明确版本边界并禁止误用旧库。参见 [Drizzle 迁移说明](https://orm.drizzle.team/docs/migrations) |
| S2 · 删除和数据保留 | [删人请求](../packages/auth/src/account-deletion.ts#L107)只检查 HTTP 状态，早于[用户删除事务](../packages/auth/src/account-deletion.ts#L203)。[订阅回调](../packages/auth/src/analytics.ts#L143)仍会带原身份。[删除审计](../packages/auth/src/admin.ts#L192)可留下[姓名和邮箱](../packages/auth/src/admin.ts#L59)，[读接口](../packages/api/src/audit-log.ts#L120)返回快照 | 个人事件停止和财务处理分开，检查异步清理结果并限制旧记录及导出。保留有依据的最少审计内容。[PostHog 数据删除](https://posthog.com/docs/privacy/data-storage#data-deletion)和 [OWASP 日志排除项](https://cheatsheetseries.owasp.org/cheatsheets/Logging_Cheat_Sheet.html#data-to-exclude) |
| S3 · 授权与返回值 | [初始 ID 直接获得权限](../packages/auth/src/admin.ts#L119)，[封禁的目标限制](../packages/auth/src/admin.ts#L327)不能自动覆盖解封、改权、撤销和代登。单会话撤销的[客户端处理](../apps/web/src/lib/admin-users.ts#L169)与[审计判定](../packages/auth/src/admin.ts#L401)还需覆盖业务返回失败的分支 | 后台与自助入口都要检查真实操作者、目标和是否代登。保留本人自助删号。明确测试 `success: false` 或未知结果。依据 [Better Auth 初始 ID](https://better-auth.com/docs/plugins/admin#admin-userids)及 [OWASP 授权指南](https://cheatsheetseries.owasp.org/cheatsheets/Authorization_Cheat_Sheet.html) |
| S4 · 统计分母 | [账号与关联账号表](../packages/db/src/schema/auth.ts#L12)不能还原创建时的自助或代建、内测和可观测状态。直接数当前存量会遗漏已删除账号，按是否活跃反选会抬高转化率 | 创建时留存必要的分组事实和采集资格，按批准的保留规则处理。历史不可还原则不补推全量。按[项目工程规则](../AGENTS.md#L5)核对时间、归属、持久化和返回范围 |
| S5 · 发布策略需统一 | [分析文档](./analytics.zh-CN.md#L70)要求生产采集，[发布默认](../.github/workflows/deploy.yml#L39)只强制邮件。[下发脚本](../scripts/dokploy-provision.ts#L585)的采集配置不能证明具备读取及删除能力 | 按具体部署确认必选集成。分别验浏览器与服务端同项目、只读聚合、删人凭证、区域、IP 与保留策略。[PostHog Endpoints 的读取权限](https://posthog.com/docs/endpoints) |

## 产品规格审核（Spec）

| 编号 | 复审证据 | 已写入方案的处理要求 |
| --- | --- | --- |
| P1 · Apple 金额与身份 | [Subscriber Report](https://developer.apple.com/help/app-store-connect/reference/reporting/subscriber-report/)没有可直接匹配的逐笔交易号，订阅者 ID 还可能为空或重置。[解析结果](../packages/better-auth-app-store/src/apple.ts#L107)未保留购买时间、金额及币种，[快照更新](../packages/better-auth-app-store/src/drizzle.ts#L162)无法还原所有续费 | 日报按批次进入金额图，独立验签交易用于可证归属。交易 ID 用于去重，原始 ID 串联订阅。转移或恢复不改写历史。保留[交易价格精度](https://developer.apple.com/documentation/appstoreserverapi/price)，不将日报与通知金额相加 |
| P2 · 币种 | [订阅目录](./subscriptions.zh-CN.md#L41)为 USD，[点包](../apps/server/src/billing/prepaid-payments.ts#L407)与[订阅](../packages/auth/src/stripe-billing.ts#L187)配置不同，不能仅凭目录认定所有客户都支付 USD | 核实 [Stripe 本地币支付](https://docs.stripe.com/payments/currencies/localize-prices/adaptive-pricing?payment-ui=stripe-hosted)是否启用及历史覆盖，实际支付、[退款](https://docs.stripe.com/api/refunds/object)、集成计价与结算分栏 |
| P3 · 删号承诺 | [确认框](../apps/web/src/components/admin/admin-user-dialog.tsx#L125)称不会取消订阅，[后端](../packages/auth/src/account-deletion.ts#L161)尝试 Stripe 期末停续，失败仍继续删除，[邮件](../packages/auth/src/account-deletion.ts#L135)仍承诺不续费。分析清理也可能仅受理 | 分开告知用户账号、Stripe、Apple 和分析清理的结果。Apple 登录凭据撤销仍需[单独验证](./account-deletion.zh-CN.md#L79)。[Apple 删号指引](https://developer.apple.com/support/offering-account-deletion-in-your-app/) |
| P4 · 注册和激活 | [分类函数](../packages/auth/src/analytics.ts#L56)与[新用户钩子](../packages/auth/src/index.ts#L91)跳过原生社交注册，符合[原生文档中的已知缺口](./native-ios-auth.zh-CN.md#L49)。[浏览生命周期](../apps/web/src/components/analytics-lifecycle.tsx#L12)未排除[代登身份](../apps/web/src/components/app-shell.tsx#L170) | 仅首次真实创建时记注册。隔离后台、所有代登会话和测试。按用户允许的行为样本算激活，账号库算新增。AI 每次有效完成可计一次，聚合时区分首次和回访 |
| P5 · 跨期指标 | [结账请求](../apps/web/src/routes/pricing.tsx#L136)发生在实际付款前。[漏斗日期范围](https://posthog.com/docs/product-analytics/funnels)会影响后续步骤。[留存](https://posthog.com/docs/product-analytics/retention)有首次、重复和累计等不同设置 | 定义入组和完整观察窗。首付按账号首次正额支付判断，购买漏斗按可证的流程关联。只把准确 D7 回访计入 D7。校验晚到、跨月、渠道和商品不匹配 |
| P6 · 订阅状态 | [现有事件契约](../packages/analytics/src/index.ts#L53)有 Stripe 激活、计划取消及结束，[Apple 事件入口](../apps/server/src/index.ts#L54)记录异常。[Apple Cancel](https://developer.apple.com/help/app-store-connect/reference/reporting/subscription-events/)按订阅期结束统计 | 区分自动续费决定、实际结束与收款。正额试用转付费可以是首次支付，免费激活和恢复不能算首次支付。缺少历史只展示当前状态 |

**审核结论。** 工程侧 4 项实现差距和 1 项发布决策，最先解决 S1 的存量升级问题。产品侧 6 项，最先解决 P1 的 Apple 金额与归属边界。两侧对删除、注册等有重叠，不相加计为独立缺陷。第二轮提出的窗口成熟、同秒交易、日报修订、可观测样本、自助删号例外和读取凭据等修订已纳入整体方案。代码问题仍待实施。

## 现有后台的回归清单

| 流程 | 当前证据 | 发布前要看到的结果 |
| --- | --- | --- |
| 角色与用户操作 | [导航](../apps/web/src/components/admin/admin-nav.tsx#L21)和[用户页](../apps/web/src/routes/admin/users.tsx#L178)没有完全按角色裁剪。此前静态渲染中 Support 和 Operator 都看到新建、编辑、删除入口，服务端拒绝越权调用 | 所有入口、菜单、直接访问和 API 一致。禁用后刷新身份不会留下旧缓存。反馈权限说明与实际操作一致 |
| 收件箱与登录 | [返回地址](../apps/web/src/routes/admin/route.tsx#L21)只保留路径，模拟会话过期时丢失反馈 ID 与审计过滤条件。[反馈详情](../packages/api/src/routers/app-feedback.ts#L22)的截图权限与[说明](./app-feedback-rating.zh-CN.md#L108)存在差异 | 登录后恢复原详情并重新鉴权。未授权、截图过期、无此记录分别提示。匿名联系方式不用于自动关联账号 |
| 状态与审计 | [反馈写入](../packages/api/src/routers/app-feedback.ts#L32)分两步提交。此前模拟审计插入失败后接口报错，状态却为 done，审计为 0 条。[撤销单个会话](../packages/auth/src/admin.ts#L506)使用令牌前缀，按[用户 ID](../packages/api/src/routers/admin-users.ts#L60)追不到 | 状态和审计一起成功或一起回滚。并发处理一次只发生一个有效变更。单会话和全部会话撤销均按用户核查且不记录令牌 |
| 分页与导出 | [表格](../apps/web/src/components/admin/admin-data-table.tsx#L88)仅排序当前页，导出读取原数组。[审计页](../apps/web/src/routes/admin/audit.tsx#L44)与[接口约束](../packages/api/src/audit-log.ts#L20)不同。此前 5 条记录请求第 3 页，界面显示第 1 页但列表为空 | 用 45 个用户核验跨页排序与筛选。表头、页码、URL、请求范围一致。重新请求有效页。导出授权列与顺序逐行比对 |
| 双渠道权益 | [README](../README.zh-CN.md#L22)及[内购说明](./app-store-subscriptions.zh-CN.md#L5)主张共享权益，[原生登录文档](./native-ios-auth.zh-CN.md#L12)仍称独立。[订阅读取](../packages/auth/src/subscription-status.ts#L8)只查 Stripe，[档案预付统计](../packages/api/src/routers/admin-users.ts#L51)未过滤生产模式 | 确定商品映射并同步契约。逐条核对下方权益样本。支付流水、授予权限、订阅点数与充值点数分开展示 |
| 配置和开关 | [设置](../apps/web/src/components/admin/runtime-settings-panel.tsx#L182)与[开关](../apps/web/src/components/admin/feature-flag-drawer.tsx#L65)恢复时提示不够明确。已有[运行求值](../packages/api/src/routers/feature-flags.ts#L91)，本轮未找到实际产品功能消费证据 | v2 恢复 v1 生成 v3，界面显示来源和新版本，冲突不覆盖。用真实入口验证开关命中、未命中、关闭和回滚，不能只看预览 |
| 渠道接入 | [部署说明](./deployment.zh-CN.md#L64)较[订阅说明](./subscriptions.zh-CN.md#L64)漏列 `invoice.paid`。[模板 Apple 身份](../packages/env/src/apple-application.ts#L6)是示例，订阅组不能通过[校验](../packages/better-auth-app-store/src/apple.ts#L84)。现有内购凭据不能证明具备报表权限 | 在目标部署核对 Stripe 的订阅、点包端点及各自密钥和事件。核对 Apple 应用、商品与供应商范围，验证报表下载和修订。无线上证据时不判断实际收入 |

### 权益样本

此前在隔离 PostgreSQL 中以合成账号、测试应用身份和模拟已验证快照核对。以下只描述工作区行为。目标是同一 Pro 商品按任一有效来源授权，余额另查。

| 账号 | Apple 权益判断 | 后台、助手及存储 | 仅 Pro 的开关 |
| --- | --- | --- | --- |
| 仅 Apple 生产有效或仍在有效宽限期 | 有效 | 均为 Free | 未命中 |
| Apple 已过期、撤销、宽限结束或仅 Sandbox | 生产无有效记录 | 均为 Free | 未命中 |
| Stripe 有效，或 Stripe 和 Apple 同时有效 | 按 Apple 自身状态 | 订阅、Pro、Pro，未解释双来源 | 命中 |
| 无订阅的普通用户、Support、Operator | 无 | 均为 Free | 未命中 |
| 无订阅的 Admin | 无 | 管理员、Pro、Pro | 命中 |

同一账号的生产和测试各一笔点包订单、一次结算，现有档案合计为 2 笔、2 次。修正后生产视图应各显示 1，测试记录只能在对应环境查看。

## 验证记录与边界

| 核查方式 | 观察结果 |
| --- | --- |
| 本轮隔离测试 | 使用测试环境、关闭真实 Apple 网关，覆盖 Web 用户与设置、分析同意、身份、计费、Apple 规则、开关及助手额度。28 个文件共 193 项通过，1,021 个断言。与之前的测试有重叠，不累计 |
| 本轮 PostgreSQL 18 | 使用[现有测试入口](../scripts/test-postgres.ts)在临时本机容器的独立库运行恢复、钱包、IAP、邮箱验证、删号、用户、设置、开关、Apple 管理、存储、反馈，共 11 组通过。测试库已清理 |
| 额外升级演练 | 在两个独立库使用生产相同的 Drizzle 迁移器。空库重复执行当前迁移成功，历史为 2 条。另一库先应用 `ce204aa` 保存的 6 条迁移并插入合成用户，再应用工作区迁移，出现 `relation "app_client_config" already exists`，旧用户仍存在，`admin_audit_log` 未建成 |
| 额外恢复演练 | 在回滚事务中分别隐藏开关审计表、设置审计的 reason 列，[现有恢复探针](../scripts/verify-restored-schema.sql#L8)均仍返回正常的用户计数。隐藏统一审计表才拒绝通过。[就绪检查](../apps/server/src/index.ts#L156)也应覆盖开关、开关审计、统一审计表及必要字段 |
| 身份与删除模拟 | 原生 Apple 首登及重登创建 1 名用户，分类为空。允许采集时后台页和代登页均触发浏览回调，拒绝时未触发。模拟 Stripe 停续失败仍删号并生成不续费邮件。模拟 PostHog 两种 202 响应，含失败项者仍正常返回，迟到订阅回调仍可生成原身份的分析事件 |

### 可复算的验收数据

以下为人工设定的测试输入，已单独复算金额、去重示例、统计窗口和日期边界。它们供将来对照业务接口与 UI，不能视为新功能测试通过。

| 输入 | 期望 |
| --- | --- |
| Stripe 年单 USD 200、点包 USD 5、Apple 购买 USD 29.99、同日部分退款 USD 1.67 且数量为 0 | 销售 USD 234.99，净销售 USD 233.32。重复通知和重复导入三次不变，年单月化约 USD 16.67 |
| 次日撤销上述退款。另有 CAD 13.70 实付、一笔测试单、待决争议和退款申请 | 次日增加 USD 1.67，不增加首付人数。CAD 单列，其余不改变 USD 净销售 |
| 100 个已观察满 7 天的注册账号中，60 个可观测账号有 15 个在 24 小时内激活。全部 100 人中 10 个首次付款，1 人跨渠道再购。另有可观测访客 200 人、可关联注册 40 人 | 激活率 25%，首付转化率 10%，11 笔销售，访客注册率 20%。若无法核实付款历史，只展示可证分项 |
| UTC 1 月 31 日 23:30 注册，2 月 1 日 00:15 激活，2 月 8 日或 9 日回访 | 激活计入 1 月注册批次，2 月 8 日算 D7，9 日不算。等于注册后 24 或 168 小时的事件不计入对应的半开窗口 |
| 2026 年 3 月 8 日和 11 月 1 日的太平洋报告日 | 当日分别为 23 和 25 小时，按本地相邻午夜切分，不能固定减 24 小时 |

**尚未验证。** 线上 Stripe 和 PostHog 连接需要重新认证，本轮以公开资料和本地隔离验证为准。没有读取生产交易、实际 PostHog 事件或 Apple 销售日报，没有核验原生 App 的前端埋点，也未运行新界面的浏览器端到端验收。实施前需由产品确认权限矩阵、激活事件、观察窗口、保留要求及本部署必选集成。待实现的验收统一见[整体方案](./admin-plan.zh-CN.md)。
