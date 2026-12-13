# 订阅与 Stripe 运行手册

[English](subscriptions.md) | **简体中文**

> 状态：Current · 2026-12-12
> 实现：Better Auth 1.7.30 官方 Stripe 插件 + Stripe Node 23.1.0 + Hosted Checkout/Portal。

## 1. 权威边界

本页说明 Stripe 链路。统一的 `accessSource` 还包括 `apple`、`admin` 和 `free`。已核验且仍有效的正式 Apple 订阅也提供 Pro 权益。双渠道有效时展示 Stripe 订阅，管理员授权独立计算。Apple 不重复发放 Stripe 点数。营收以[报表核对流程](./admin-implementation.zh-CN.md)为准。

Stripe 是支付和订阅生命周期的外部权威，Better Auth 插件负责验证 Stripe Webhook 并把状态同步到
PostgreSQL。应用只读这份 owner-scoped projection 判定权益，不在每个请求同步查询 Stripe，也不因浏览器
返回 success URL 直接授权。

管理员权限是独立的应用访问来源，不是 Stripe 订阅。Better Auth Admin Plugin 识别的管理员直接获得
Pro 产品额度，但仍受同一套 Pro 运行限额；应用不会伪造 subscription 记录，也不会要求付款。

官方依据：

- [Better Auth Admin plugin](https://better-auth.com/docs/plugins/admin)：管理员角色与 bootstrap user id；
- [Better Auth Stripe plugin](https://better-auth.com/docs/plugins/stripe)：官方插件、客户端、schema、Webhook 和 Portal；
- [Better Auth hooks](https://better-auth.com/docs/concepts/hooks) 与
  [rate limiting](https://better-auth.com/docs/concepts/rate-limit)：服务端前置校验、endpoint 规则与扩容时共享存储；
- [Stripe products and prices](https://docs.stripe.com/products-prices/how-products-and-prices-work)：Product/Price 的权威模型；
- [Stripe subscriptions integration](https://docs.stripe.com/billing/subscriptions/build-subscriptions)：Hosted Checkout、Webhook provision 和 Portal；
- [Stripe subscription webhooks](https://docs.stripe.com/billing/subscriptions/webhooks)：异步状态变化和访问控制；
- [Stripe API keys](https://docs.stripe.com/keys)：secret/restricted key 只在服务端和 secret store 中使用；
- [Stripe advanced fraud detection](https://docs.stripe.com/disputes/prevention/advanced-fraud-detection)：Hosted Checkout/Stripe.js 可能按风控加载 hCaptcha；
- [Better Auth 1.7 upgrade](https://better-auth.com/docs/guides/1-7-upgrade-guide)：issuer/accountId 身份迁移与维护窗口要求。

## 2. Stripe Dashboard 一次性配置

### Product 与 Price

创建一个代表同一权益的 `Northwind Pro` Product，并在该 Product 下创建两个固定 recurring Price：

| 环境变量 | Stripe interval | Better Auth plan |
| --- | --- | --- |
| `STRIPE_PRICE_PRO_MONTHLY` | month × 1 | `pro-monthly` |
| `STRIPE_PRICE_PRO_YEARLY` | year × 1 | `pro-yearly` |

两个 Price 必须 active、同 Product、使用 USD、固定正整数金额。服务启动后 catalog 会从 Stripe 读取并
验证这些属性，前端不保存价格，也不会收到 Price ID。

不要为同一权益的不同计费周期创建多个 Product。价格和周期是 Price 的属性；Product 表示卖的东西。

当前自助式包装只有两个权益层级：

| 层级 | 价格 | 权益边界 |
| --- | --- | --- |
| Free | $0 | 最新与历史榜单、数据新鲜度与覆盖率、私有会话历史，以及每天 5 次完整 Northwind AI 请求 |
| Northwind Pro | $20/月或$200/年 | Free 全部能力，以及每天 100 次 Northwind AI 请求 |

年付在界面按 `$16.67/month` 展示，同时必须明确标注 `$200 billed yearly` 和节省 17%。周付已停止
销售；Stripe 中的旧 Price 保持 inactive，不再进入应用配置或新 Checkout。

### Webhook

创建 endpoint：

```text
https://<API_DOMAIN>/api/auth/stripe/webhook
```

至少订阅：

- `checkout.session.completed`
- `customer.subscription.created`
- `customer.subscription.updated`
- `customer.subscription.deleted`
- `invoice.paid`

生产营收报表还需订阅[报表手册中的收款、退款和争议事件](./admin-implementation.zh-CN.md#stripe)。本地开发命令只转发上述生命周期事件。

把 endpoint 自己的 signing secret 保存为 `STRIPE_WEBHOOK_SECRET`。它不是 API key，测试和生产 endpoint
各有独立 secret。签名验证和事件处理由 Better Auth 官方插件完成，不再编写第二套 Webhook handler。

本地 Sandbox 使用 Stripe CLI 转发同一组事件；`apps/server/.env` 中的 signing secret 必须来自当前 CLI
profile。项目已提供入口：

```sh
bun run dev:stripe
```

它将事件转发到 `http://localhost:3000/api/auth/stripe/webhook`。本地开发时需要与 `bun run dev` 同时运行。

### 每月助手点数

设置 `SUBSCRIPTION_MONTHLY_POINTS=800` 即可为月付 20 美元和年付 200 美元的 Pro 用户每个服务月发放 800 点。选择 `COPILOT_MODEL_PROVIDER=deepseek` 与 `COPILOT_MODEL=deepseek-flash`，或选择 `openrouter` 与 `openai/gpt-4o-mini`，并设置对应厂商凭据。内置费率按每百万 token 计，普通输入 100 点、输出 400 点，缓存读取在 DeepSeek 为 10 点、在 OpenRouter 为 50 点。显式设置 `PREPAID_TEXT_CATALOG` 会覆盖内置费率，自定义目录需含所选助手模型。已有部署仍可用 JSON 对象分别指定两档额度。

Stripe 限制密钥需可读取发票、发票明细、价格和订阅。部署迁移后，对已付款的存量订阅先执行一次对账，再开放流量。漏收发票可重跑同一命令。

```sh
bun --env-file=apps/server/.env packages/auth/scripts/reconcile-subscription-credits.ts --all
```

月付和年付的未用点数都在下一个订阅月边界失效。立即取消按 Stripe 的实际终止时间截止。只在后台退还现金会保留订阅，运营要收回之后的权益时需同时取消。更换价格时须先安排旧 Price ID 对应订阅的迁移。

### Customer Portal

分别在 Sandbox 与 Live mode 配置 Portal：品牌、invoice history、payment method update、cancel at period
end，以及允许切换的月付和年付 Pro Price。应用只创建短期 Portal session，不复制账单管理 UI。

Hosted Checkout 位于 `checkout.stripe.com`。Stripe 可能在该托管页加载 hCaptcha 作为高级欺诈
信号；正常用户通常不会看到交互题，只有风控要求挑战时才在支付页出现。它不在 Northwind
源码或 Stripe Dashboard 的独立设置菜单中，也不应另外集成或默认关闭。排障时在 Checkout
页浏览器 Network 中筛选 `hcaptcha`，不要把自动化浏览器被挑战误判为应用故障。

### Secret key

按实际功能配置受限密钥，逐项验证客户、商品与价格、订阅、Checkout 和 Portal 的权限。启用报表后还要验证读取当前账号、余额流水、收款、退款、争议、发票付款关联和发票行。核对失败应进入待核查状态。Webhook 在服务端用独立签名密钥验签。

## 3. 服务端环境变量

整组留空表示本地禁用；只填写一部分会在启动时 fail fast：

```dotenv
STRIPE_SECRET_KEY=rk_live_xxx
STRIPE_WEBHOOK_SECRET=whsec_xxx
STRIPE_PRICE_PRO_MONTHLY=price_xxx
STRIPE_PRICE_PRO_YEARLY=price_xxx
```

生产值放在被 Git 忽略的 `.env.dokploy.local`（或同名进程环境变量），由供给脚本注入 Dokploy，仅进入 API
容器；本地 `apps/server/.env` 永远保留 Sandbox 值。供给脚本会拒绝 test/claimable key，部署 smoke 还会
再次检查 `/readyz` 的 `billing.livemode=true`，防止配置回退。当前使用 Hosted Checkout，因此浏览器不需要
publishable key。

首次从 Sandbox 切换到 Live 时，迁移 `0011_stripe_live_cutover` 只终结从未生成 Stripe Subscription、
且与所属用户 Customer ID 精确匹配的废弃 Checkout 占位记录，同时清除该用户的旧 Sandbox Customer
ID。已有 Stripe Subscription、其他用户和任何无法可靠识别的记录都不会被修改；之后 Better Auth 会在
用户首次 Live Checkout 时创建新的 Live Customer。

## 4. 状态与权益策略

| Stripe 状态 | Pro 权益 | 用户行动 | 是否允许新 Checkout |
| --- | --- | --- | --- |
| `active`, `trialing` | 是 | 正常使用；可进 Portal | 否 |
| `past_due`, `unpaid`, `paused`，或已有 Stripe Subscription ID 的 `incomplete` | 否 | 进入 Portal 修复 | 否 |
| 尚未生成 Stripe Subscription ID 的本地 `incomplete` Checkout 占位 | 否 | 重新发起 Checkout | 是 |
| 未知的非终止状态 | 否（fail closed） | 进入 Portal/人工检查 | 否 |
| `canceled`, `incomplete_expired` | 否 | 可重新订阅 | 是 |

`cancel_at_period_end=true` 时 Stripe 状态在实际结束前仍为 active，因此权益持续到 `periodEnd`。Better
Auth 会在最终 success URL 前使用中间跳转等待 Webhook projection；浏览器仍只触发重新读取，不自行写入
或授予权限。

`GET /api/billing/status` 只按 Better Auth session 的 `user.id` 查询，不接受客户端 resource ID；响应不含
Customer ID、Subscription ID、resourceId 或内部 metadata。若状态读取失败，Pricing 会禁用 Checkout，
避免生成重复订阅。

助手与 Web 共用服务端权益。按 `admin → subscription → apple → free` 判定，前三者使用 Pro 限额。Free 默认最多 5 次运行/5 分钟、5 次运行/UTC 日，Pro 默认最多 10 次运行/5
分钟、100 次运行/UTC 日。只有用户主动发起的 Agent Run 才会预留额度，失败或取消的运行会释放预留。
计数写入现有 PostgreSQL `usage_buckets`，以不可逆用户哈希作为主体，跨实例一致，不依赖进程内计数。

额度在 Admin → Settings（`/admin/config`）维护。每次新运行和用量查询读取同一份
数据库配置，当前运行继续使用原额度快照；修改额度不清空已有用量。首次保存前兼容四项
`ASSISTANT_*_RUN_LIMIT_*` 环境变量，缺省值来自共享合同。首次实际保存后全部额度由数据库接管。

配置与审计写入 `runtime_settings` 和 `runtime_settings_audit`。
用量计数继续复用 `usage_buckets`。默认值、并发保存与发布步骤见[配置与 Admin Settings](./configuration.zh-CN.md)。

Better Auth 的生产默认 rate limit 保持启用；创建 Checkout 与 Portal session 另外限制为每个来源每分钟
10 次。`/subscription/upgrade` 还有服务端 before hook：只要本地仍有非终止订阅，就拒绝新 Checkout，
管理员和拥有有效 Apple 权益的用户同样被拒绝新 Checkout，不能通过绕过前端制造重复订阅或无意义付费。已有真实订阅仍可进入 Portal
取消，管理员产品访问不随该订阅结束。当前 Dokploy 是单个常驻 API 实例，因此沿用官方默认内存计数；横向
扩容前必须改为 Better Auth 的 PostgreSQL 或共享 secondary storage。Webhook 不套用该自定义限流，避免
阻断 Stripe 的合法重试。

## 5. 新项目安装

在独立空库执行 `bun run db:migrate`。模板基线已包含 Better Auth、Stripe 订阅、点包、运行设置和审计。[报表迁移](../packages/db/src/migrations/0002_admin_reporting.sql)增加注册事实、报表批次、收付款记录、清理待办和点包支付确认时间。再次执行应无重复记录。切分环境时使用独立数据库和渠道凭据。

## 6. Sandbox 回归与 Live 验收

每次改变计费逻辑，都先在 Stripe Sandbox 完成：

1. 新用户分别完成月付和年付 Checkout，Webhook 后显示正确金额、周期和 active 状态；
2. 重复点击 Pricing 只进入 Billing/Portal，不生成第二个 Subscription；
3. Portal 切换周期、更新卡、设置 period-end cancellation，状态经 Webhook 回写；
4. 使用 Stripe 测试卡制造 payment failure，应用撤销权益、提示修复且禁止新 Checkout；
5. 取消真正结束后可重新订阅；跨用户无法读取或管理另一个 Subscription；
6. 重放 Webhook 不产生重复记录；签名错误返回失败；API 日志不出现 key、签名、Customer ID；
7. `bun test`、`bun run check-types`、`bun run build`、空库 migration 和 migration idempotency 全部通过。

接入方启用 Live 后，用自己的正式账户核验 `/readyz`、商品与价格、签名通知和首个完整销售日。Sandbox、未付款 Checkout 和已授权赠送权益都不计为销售。删号时按[回执](./account-deletion.zh-CN.md)核实期末停续。税务配置按接入方实际需求另行审核，见 [Stripe Tax for Checkout](https://docs.stripe.com/tax/checkout)。
