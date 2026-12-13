# PostHog 分析与归因

[English](analytics.md) | **简体中文**

PostHog 是浏览器行为、获客归因、注册和订阅转化的分析目的地。浏览器端与服务端事件使用同一个项目 token，并在完成身份识别后使用同一个 Better Auth `user.id`。

## 事实来源不变量

| 关注点 | 事实来源 | 持久化与时机 |
| --- | --- | --- |
| 浏览器隐私策略 | 服务端根据可信的 `CF-IPCountry` 解析出的 `opt_in` / `opt_out` 策略；显式的部署模式和未知国家都失败关闭（fail closed）为 `opt_in` | 浏览器只收到策略类别，绝不会收到国家。严格国家列表可在运行时配置，且必须经过产品/法务审核。 |
| 浏览器偏好 | 本地存储中的 `northwind.analytics-consent.v1`，可被 GPC/DNT 覆盖 | 显式选择始终覆盖地区默认值。在 `opt_in` 下，`pending` 不发送任何数据；在 `opt_out` 下，`pending` 允许采集。`denied` 和浏览器隐私信号始终不发送任何数据。撤回同意会停止采集并清除 PostHog 浏览器身份。 |
| 匿名获客 | `posthog-js` 浏览器身份 | 只有在分析处于启用状态且尚未认证时，UTM/referrer 属性才会持久化在 PostHog 浏览器存储中。禁用期间收集的活动既不会发送，之后也不会补发。 |
| 大致地理位置 | 浏览器请求可能由 PostHog 补充地理信息；服务端事件设置 `disableGeoip: true`；由 PostHog 项目负责丢弃原始 IP | 派生出的浏览器地理信息可保留用于分析，但原始客户端地址必须在摄取时丢弃。开启丢弃只对此后生效，不会删除历史 IP 数据。 |
| 账号身份 | Better Auth `user.id` | `identify(user.id)` 合并登录前的浏览器活动；登出时调用 `reset()`。邮箱绝不作为 distinct ID。 |
| 注册 | Better Auth 用户创建数据库 hook | `user_signed_up` | 认证服务端 | `auth_method`、`signup_platform`、`observable_at_signup`、`event_source` |
| `note_created` | Web 保存成功 | `definition_version`、`source`、`has_attachment`。助手确认保存和页面保存使用同一契约 |
| `payment_succeeded` | 确认付款的服务端 | `channel`、`product`、`event_source`、`purchase_type`。只发送可归属的已核实正额付款，使用发生时间与去重标识 |
| 结账意图 | 浏览器中的定价操作 | `billing_checkout_started` 表示已认证的客户端请求了 Hosted Checkout；它不是收入。 |
| 订阅激活 | 经 Better Auth 处理的、已验证的 Stripe webhook | `subscription_started` 只在 Stripe 确认订阅后发出。Stripe 事件时间和确定性的 UUID 使 webhook 重试具有幂等性。 |
| 取消 / 结束 | 经 Better Auth 处理的、已验证的 Stripe webhook | 计划中的取消与订阅实际结束保持为两个独立事件。 |

分析失败绝不会导致认证、账单投影或 Stripe webhook 处理失败。PostHog 是下游观察者，而不是授权或计费的权威来源。

## 事件契约

共享的类型契约位于 `packages/analytics/src/index.ts`。产品在自己的代码（`apps/web/src/product/analytics.ts`）中通过声明合并（declaration merging）向 `ProductAnalyticsEvents` 添加自己的事件，因此这些事件和平台事件一样带有类型，而平台无需为它们命名。

| 事件 | 归属方 | 重要属性 |
| --- | --- | --- |
| `user_signed_up` | 认证服务端 | `auth_method` |
| `assistant_opened` | Web | `source`、经过清理的 `path` |
| `billing_interval_selected` | Web | `billing_interval` |
| `billing_checkout_started` | Web | 套餐、周期、以美分计的 USD 金额 |
| `billing_checkout_failed` | Web | 有限的失败类别；绝不是原始错误信息 |
| `subscription_started` | Stripe webhook | 套餐、周期、状态、以最小货币单位计的目录价格、币种 |
| `subscription_cancel_scheduled` | Stripe webhook | 套餐、周期、状态 |
| `subscription_ended` | Stripe webhook | 套餐、周期、状态 |

浏览器仅在允许采集时发送经过白名单过滤的页面与行为。后台、员工、代登会话、退出和撤回同意会暂停产品采集或重置身份。禁用自动点击、录屏、任意文本和错误捕获。保留受限的来源字段和清理后的路径，禁止发送查询字符串、邮箱、正文、原始错误和订单号。

服务端业务事件按独立策略处理。仅在生产环境启用采集并检查账号和员工身份，删除账号时暂停。浏览器偏好只控制设备端分析。注册时可观测标识仅用于划定激活样本，不能用于授权。隐私声明需分别说明两类处理。

## 地区策略

`ANALYTICS_PRIVACY_MODE` 是 Web 进程的仅服务端运行时设置：

- `opt_in`（安全默认值）：在访客允许之前，分析保持关闭。
- `opt_out`：分析默认启用，GPC/DNT 和持久化的隐私控制可以将其禁用。
- `geo`：服务端读取 Cloudflare 的 `CF-IPCountry`。`ANALYTICS_OPT_IN_COUNTRIES` 中的国家使用 `opt_in`；其他所有有效国家使用 `opt_out`。缺失、`XX` 或格式错误的值使用 `opt_in`。

默认的严格列表为 EEA + 英国 + 瑞士 + 加拿大，这是一条保守的工程基线，而不是详尽的法律结论。`ANALYTICS_OPT_IN_COUNTRIES` 的变更由产品/法务负责。部分无效的覆盖值会被拒绝，而不是悄悄削弱严格列表；随后根加载器会回退到 `opt_in`。策略在每个加载的文档中解析一次；完整刷新会重新评估策略，而不会为每次客户端路由切换增加一次策略请求。只有在启用了 Cloudflare IP Geolocation、且源站只接受来自可信 Cloudflare 路径的 Web 流量时，生产环境才可以使用 `geo`；否则请使用 `opt_in`。响应按 `CF-IPCountry` 进行 Vary，PostHog 绝不会从该策略解析器收到国家值。

## 配置

在两个运行时中使用同一个 US Cloud 项目 token：

```dotenv
# apps/web/.env or Web image build arguments
VITE_POSTHOG_PROJECT_TOKEN=phc_xxx
VITE_POSTHOG_HOST=https://ingest.northwind.dev

# apps/server/.env or API runtime environment
POSTHOG_PROJECT_TOKEN=phc_xxx
POSTHOG_HOST=https://us.i.posthog.com
```

浏览器事件使用第一方 Cloudflare Worker 作为 `api_host`；SDK 保留 `ui_host=https://us.posthog.com`，以便链接、工具栏和回放工具仍与 US Cloud 项目关联。Worker 必须将可信的 Cloudflare 客户端地址作为 `X-Forwarded-For` 转发，使 PostHog 派生出的是用户的地理位置而非代理的地理位置；同时要剥离入站 cookie，并保留文档所述的 `/static/*`、`/array/*` 和 API 路由行为。服务端事件绕过 Worker，直接发往 US 摄取主机。两个运行时共享项目 token 和身份契约，但有意不共享摄取主机。

新模板默认允许关闭 PostHog。若部署策略 `REQUIRED_INTEGRATIONS` 包含 `posthog`，必须配置两端 token 和正确的主机。服务端配置改变后重新 provision，浏览器配置改变后重建 Web 镜像。采集故障不应中断注册、支付或使用产品。正式采集前确认处理协议、项目区域、数据保留期和原始 IP 丢弃设置。

## Admin 增长视图

使用 [Admin 接入说明](./admin-implementation.zh-CN.md) 配置 UTC 固定端点 `admin_growth_v1` 和只读凭据。Web 访客、注册后 24 小时激活、活跃、留存和按来源分组均限于可观测样本。样本和本地全量账号分开展示。更换核心动作时同步版本、查询和样例验证。删除人员与事件使用独立凭据和[删号核验](./account-deletion.zh-CN.md)。

`list_price_minor` 表示目录价格，结账与订阅激活表示行为，`payment_succeeded` 只供漏斗关联。实际销售、退款和净额来自 Stripe 渠道核对和 Apple Subscriber Report，报表作业不补发行为事件。

官方参考：[JavaScript Web SDK](https://posthog.com/docs/libraries/js)、[Cloudflare reverse proxy](https://posthog.com/docs/advanced/proxy/cloudflare)、[在项目级别丢弃 IP 地址](https://posthog.com/docs/privacy/data-storage#discarding-ip-addresses-at-project-level)、[识别用户](https://posthog.com/docs/getting-started/identify-users)、[UTM 细分](https://posthog.com/docs/data/utm-segmentation)、[Node.js SDK](https://posthog.com/docs/libraries/node) 和[事件去重](https://posthog.com/docs/data/events#event-deduplication)。
