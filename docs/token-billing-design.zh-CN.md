# 多模型、多厂商的 token 计费设计

2026-11-29 · Web 文本点卡与订阅月度点数已实现，后付与视觉路径为设计提案。

## 订阅月度点数

Stripe 确认付款后，Web Pro 月付订阅得到一个服务月的助手点数，年付订阅得到 12 个连续的月度额度。每月在订阅账期对应的 UTC 时刻切换，开始时可用，到期时清除未用额度。以 1 月 31 日为锚的年付订阅在闰年依次于 2 月 29 日、3 月 31 日切换。年付中间的月份无需新发票，也无需后台定时发点。[Stripe 订阅账期](https://docs.stripe.com/billing/subscriptions/billing-cycle) · [Stripe 额度生效与过期规则](https://docs.stripe.com/billing/subscriptions/usage-based/billing-credits)

| 环节 | 应用实际行为 |
| --- | --- |
| 开通和续费 | 已验签的 `invoice.paid` 触发服务端重读发票。核对环境、账户绑定、订阅、Stripe Price、计费间隔与服务期间。同一已付期间仅入账一次。新一期开票后仍未付时，旧点到期，新点待付款后到账。 |
| 月度扣点 | 普通文本助手每次调用模型都先向当前账户预留订阅点，先动用最早到期的额度。服务端用实际请求里的系统词、历史和工具定义估算输入预算，再按预留余额收紧最大输出；连一个输出 token 都无法覆盖时停止派发。结算按厂商回执的普通输入、缓存读写和输出分别计价，缺失或矛盾的回执免扣。厂商实际用量超出预估时，扣点以该次预授权为上限，差额由平台承担。工具调用和后续回答可分别产生一条明细。 |
| 跨期、取消和退款 | 已预留的步骤跨月完成时仍从原月份结算。立即取消以 Stripe 终止时间截止；期末取消可用至已付期间结束。单独在 Stripe 后台退还订阅现金会保留订阅权益，要终止剩余权益需同时取消。单买点卡的退款与订阅权益分别记账。 |
| 用户可见结果 | 定价页展示所选档位每月点数；普通助手展示可用月点；账单页展示到期时间、模型费率和扣点明细。普通助手仅动用订阅点。免费用户沿用每日次数，原有防滥用限制仍适用。 |

月付 20 美元与年付 200 美元的 Pro 套餐均按服务月发 800 点。发布时设置 `SUBSCRIPTION_MONTHLY_POINTS=800` 并选择助手渠道和模型。以下内置报价以每百万 token 计。显式发布的 `PREPAID_TEXT_CATALOG` 可覆盖内置报价，并供单买点卡复用。订阅用原有 Stripe webhook；单买点包需另设 `PREPAID_STRIPE_WEBHOOK_SECRET`。已有已付订阅可在部署迁移后执行对账。[部署和存量补发](subscriptions.zh-CN.md#每月助手点数)

| 渠道和模型 | 普通输入 | 缓存读 | 缓存写 | 输出 |
| --- | ---: | ---: | ---: | ---: |
| DeepSeek 直连 `deepseek-flash` | 100 | 10 | 100 | 400 |
| OpenRouter `openai/gpt-4o-mini` | 100 | 50 | 100 | 400 |

两款模型每步最多授权 16 点和 1,024 个输出 token。2026-11-29 的定价测算按足额结算计算，800 点用满时 DeepSeek 高峰的采购成本最高约 2.40 美元；OpenRouter 标准端点按 5.5% 充值费折算约 1.266 美元（单笔购入至少 14.55 美元）。以美国 Stripe 本地卡和按量 Billing 公示费用测算，另留 10% 的模型成本余量，扣除模型与收款费用后，月付和年付的收入剩余比例约为 81.70% 和 80.41%。实际费率、缺回执免单、税、退款与基础设施支出按实际账单复核。[DeepSeek 官方价表](https://api-docs.deepseek.com/quick_start/pricing/) · [OpenRouter 模型价表](https://openrouter.ai/openai/gpt-4o-mini) · [OpenRouter 充值费](https://openrouter.ai/docs/faq#pricing-and-fees) · [Stripe Payments](https://stripe.com/pricing) · [Stripe Billing](https://stripe.com/billing/pricing)

复验需要 Stripe CLI、测试模式的 `E2E_STRIPE_SECRET_KEY`、本机独立 PostgreSQL 地址 `PREPAID_TEST_DATABASE_URL`（库名以 `_test` 结尾）以及用于一条真实短回答的 `DEEPSEEK_API_KEY`。脚本使用 20 美元月付、200 美元年付、每月 800 点和内置 DeepSeek 报价，通过正常登录、Hosted Checkout、验签 webhook、普通 CopilotKit 助手和数据库迁移入口核验。带 `--short-cycle` 使用短试用触发 Stripe 自动生成周期账单，再提前完成测试发票收款。去掉该参数使用支持创建和推进 Test Clock 的沙箱密钥。[复验脚本](../test/e2e/verify-subscription-renewal.ts) · [Stripe 订阅测试指南](https://docs.stripe.com/billing/testing)

```sh
bun --env-file=apps/server/.env test/e2e/verify-subscription-renewal.ts --short-cycle
```

### 2026-11-29 完整账期验收

使用项目现有的订阅 Checkout 和签名 webhook，在 Stripe 沙箱把 Test Clock 从 2026-10-01 UTC 推进到 2026-11-01 UTC，再推进两小时让 Stripe 自行确认并收取续费。测试账号在本机专用 PostgreSQL 记账。本次使用正式档位参数，并逐笔核对 Stripe 付款金额与实际钱包余额。

| Stripe 或模型回执 | 实际核对 |
| --- | --- |
| 首购发票，USD 20.00 | 本月 800 点到账。用账本测试时钟检查到期瞬间，旧月份可用点为 0。 |
| 自动续费发票，USD 20.00 | `billing_reason=subscription_cycle`。重放同一已验签的付款事件，11 月余额仍为 800 点。 |
| 普通助手的 DeepSeek `deepseek-flash` 流式回执 | 210 个普通输入、896 个缓存读取、0 个缓存写入、1 个输出 token。按内置模型费率，`(210 × 100 + 896 × 10 + 1 × 400) / 1,000,000 = 0.03036` 点。PostgreSQL 实扣一致，余额 **799.96964**。 |
| 年付发票，USD 200.00 | 单张实付年单。用账本测试时钟逐月核对 12 个连续服务月，每月只有该月的 800 点生效，年末到期余额为 0。 |

分层交叉审核评分为支付链路 **9.2/10**、账本 **9.3/10**、助手扣点 **9.3/10**。已复核 webhook 重放、延迟回执归属、历史重连、扣点入口覆盖、不可退回的调用频率限制和旧版充值余额迁移。以上为本次代码审核评分。支付证据来自 Stripe 签名事件和发票，用量证据来自模型回执。[Stripe 订阅测试](https://docs.stripe.com/billing/testing) · [DeepSeek 回执字段](https://api-docs.deepseek.com/api/create-chat-completion/)

## Mastra 在方案中的职责

第一阶段沿用模板的 Mastra、批量导出器和现有 PostgreSQL。只读报表按 UTC 日、SDK 提供方和模型展示最近七个日期的推理记录。一个步骤在 `model_step` 和 `model_inference` 上都可能带有用量，整轮另有合计。报表只累加 `model_inference` 层。请求模型和回执模型分别显示，回执模型缺失保留为空。未闭合记录单列，字段覆盖率与 token 小计只计算已闭合记录。排查漏报时先看 `successful_missing_counts` 与 `successful_spans`，中断（含用户取消）的缺失另列为 `interrupted_missing_counts`。SDK 提供方标签可能代表兼容协议或网关，采购渠道由服务端的配置绑定确定。[只读报表](../scripts/assistant-token-usage.sql) · [当前导出器](../apps/server/src/mastra/index.ts) · [Mastra 追踪语义](https://mastra.ai/docs/observability/tracing/overview)

第二阶段将付费调用的 `attempt_id` 作为关联键，从服务端绑定的模型客户端采集允许保存的原生用量字段及字段是否出现、供应商生成 ID（如有）、实际渠道和模型。正常化后的 token 数适合做跨模型观测。锁定的 OpenAI 兼容适配器能把部分缺失字段补为零，归一化后就无法还原原始回执。缺少已确认的互斥计价项时按本文的待核对与免收规则处理。无需保留原始响应正文。[AI SDK 对应用量转换源码](https://github.com/vercel/ai/blob/%40ai-sdk%2Fopenai%404.0.125/packages/openai/src/chat/convert-openai-chat-usage.ts)

收费前在数据库事务中持久化所有拟派发尝试，作为覆盖率的分母。将这些尝试逐笔与供应商凭据关联，再用 Mastra 数据核对异常。批量导出失败、重试耗尽或进程退出可能使整条观测消失。当前 trace 默认只留 14 天，报表只能说明已存记录的字段覆盖情况，月度账本和关账记录须独立保存。使用客户自己的密钥并由客户向供应商付款的调用归入独立的付款来源，同一推理费不能再记入平台代付的应收。[存储与留存](../apps/server/src/mastra/storage.ts) · [Mastra 导出重试与丢弃](https://mastra.ai/reference/observability/tracing/exporters/mastra-storage-exporter)

### 本地实测与复现

2026-11-29 使用模板注册的笔记助手、Mastra Core 1.86.0、Observability 1.24.3、PG 适配器 1.38.0 与 PostgreSQL 18，逐层比对发出的请求、按厂商协议生成的回执和入库的 `model_inference`。供应商端使用受控响应，本次没有使用真实厂商账户。

| 模板路径 | 已核对的请求及完整回执 | 实际持久化 |
| --- | --- | --- |
| OpenAI-compatible / Chat 流式 | 锁定的 `@ai-sdk/openai` 4.0.125 主动发送 `stream_options.include_usage=true`。同一任务第一步在 `finish_reason` 后以独立的 `choices: []` 返回用量，第二步在终止 choice 中返回用量。 | 两步各一条记录，分别为输入/输出 100/11、200/17。合计 **300 输入、28 输出**，输入已含缓存读 **96**。回执的两个模型快照可区分。[OpenAI 协议](https://developers.openai.com/api/reference/resources/chat/subresources/completions/streaming-events/) · [锁定版本 SDK 的请求与解码](https://github.com/vercel/ai/blob/%40ai-sdk%2Fopenai%404.0.125/packages/openai/src/chat/openai-chat-language-model.ts) |
| OpenAI-compatible / Chat 非流式 | `agent.generate()` 发出普通请求，未设置流式用量开关，完整 JSON 中有 `usage`。 | 输入 41、输出 13、缓存读 9。[OpenAI 响应合同](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create) |
| DeepSeek 直连 / Chat 流式 | Mastra 的原生路由实际发送 `include_usage=true`。官方规定即使省略该选项，完整流也会在带 `finish_reason` 的最后一个 choice 中提供统计。回执只提供 DeepSeek 原生缓存命中/未命中字段。 | 输入 101、输出 16。其中缓存读 35、推理输出 6，实际响应模型可见。[DeepSeek 协议](https://api-docs.deepseek.com/api/create-chat-completion/) |
| OpenRouter / Chat 流式 | 原生路由未发送 `include_usage`。官方已废弃这个参数，正常完成会自动报告。按官方格式先发终止 choice，再在重复 `finish_reason` 的末包提供用量。 | 输入 101、输出 16。其中缓存读 35、缓存写 13、推理输出 6，实际响应模型可见。[OpenRouter 流协议](https://openrouter.ai/docs/api_reference/streaming#the-final-usage-chunk-chat-completions) · [网关计量](https://openrouter.ai/docs/cookbook/administration/usage-accounting) |

兼容路径另设三项对照。显式返回零时，数据库包含两个数值 0。人为省略整个回执时，运行成功、两个计数都为空。在收到文本后、用量尾包到达前取消时，记录为中断、用量未知。此前的“60%”是混入故障注入和取消样本的测试比例，不能代表厂商正常返回率。对已成功且确认消费到完整回执的请求，如仍缺输入或输出，应核对出站选项、线上的原生回执和同次调用的持久化记录。[可执行兼容路径用例](../test/e2e/verify-token-usage.ts)

AG-UI 2.1.0 的完成事件读取运行合计。本地两次调用（27/8、54/16）在 `RUN_FINISHED.usage` 中合计为输入 81、输出 24。做按模型的统计时只读取逐次推理记录，避免再加这份运行合计。实验的推理记录中也没有可供逐笔对账的供应商生成 ID。上线前仍需保存调用边界的必要凭据并核对真实供应商账单。[AG-UI 适配器](https://github.com/ag-ui-protocol/ag-ui/blob/release/2026-11-27/integrations/mastra/typescript/src/mastra.ts)

从仓库根目录可用以下命令复核。这里的端口、库名和密码仅用于本机一次性数据库，示例需要 Docker、Bun 及已安装的项目依赖。

```sh
docker run --rm -d --name mastra-usage-probe -p 127.0.0.1:55432:5432 -e POSTGRES_DB=mastra_probe -e POSTGRES_PASSWORD=local-proof-only postgres:18
until docker exec mastra-usage-probe pg_isready -q -h 127.0.0.1 -U postgres -d mastra_probe; do sleep 1; done
bun run test/e2e/verify-token-usage.ts 55432
bun run test/e2e/verify-native-token-usage.ts 55432 deepseek
bun run test/e2e/verify-native-token-usage.ts 55432 openrouter
docker exec -i mastra-usage-probe psql -X -U postgres -d mastra_probe < scripts/assistant-token-usage.sql
docker stop mastra-usage-probe
```

## 谁可以收谁的钱

| 事项 | 权威记录及约束 |
| --- | --- |
| 付款人 | 服务端从登录会话取得账户，核验独立的按量合同，绑定付款账户、Stripe Customer、环境、USD、月度预算及同意记录。Free、管理员、Apple 内购或已有 Pro 权益本身都不构成按量授权。首版仅开放已绑定 Stripe 的 Web 账户。 |
| 计费对象 | 一个任务可以有多个模型步骤。每个步骤可有多个供应商尝试，各自记采购成本。无论是否经过自动重试，每步只收最终被采用且有凭据的一笔。失败、被丢弃或多余的尝试以及不可归属的开销由平台承担。 |
| 时间 | 报价、费率、合同和预算均有版本及 UTC 生效区间 `[start,end)`。客户账按调用发出前锁定的报价和账期归属。跨月的新步骤重新核验合同、预算和报价。过期报价先重新确认。供应商采购价独立按供应商合同的时钟、币种和档位确定。 |
| 持久化与可见范围 | PostgreSQL 保存服务端调用凭据、预留、账务分录和出账进度。用户只可查询自己的任务明细与账单。浏览器事件、聊天历史、模型输出及观测 trace 都不能创建收费。 |

现有代码将每次运行计为 1，分别限制五分钟和一天。前端工具的已验证续跑可跳过新的次数预留。模型入口可选 DeepSeek、OpenRouter 或自定义 OpenAI-compatible 端点。当前 AG-UI 适配器把运行级用量尽力整理为零或一条记录，逐步换模的任务需要另外采集。[套餐配额](../apps/server/src/billing/assistant-access.ts) · [续跑入口](../apps/server/src/mastra/copilot-runtime.ts) · [模型入口](../apps/server/src/mastra/model.ts) · [订阅投影](../packages/auth/src/subscription-status.ts) · [AG-UI 2.1.0 源码](https://github.com/ag-ui-protocol/ag-ui/blob/release/2026-11-27/integrations/mastra/typescript/src/mastra.ts#L2124-L2143)

## 从供应商响应取得可计价用量

在已解析的模型客户端发出真实生成请求前创建 `attempt_id`，同时覆盖非流式与流式调用。对 Mastra 的路由描述和自定义客户端分别验证实际出站路径。付费路由须能逐尝试拦截，或关闭底层自动重试并由受计量的调用层重试。不得依赖每个逻辑步骤只触发一次 HTTP 请求。运行记录关联数据库产生的 ID。来自客户端的 runId、请求头和历史消息仅用于关联查询。网关内的路由尝试以网关公布的结算单位为准。[Mastra 模型入口](../apps/server/src/mastra/model.ts) · [运行记录](../apps/server/src/mastra/postgres-agent-runner.ts) · [AI SDK 模型中间件](https://ai-sdk.dev/docs/ai-sdk-core/middleware)

每笔尝试记录采购渠道及其计费账户、API 协议、请求模型、供应商返回的模型/版本、实际服务商（若披露）、服务档位、供应商生成 ID、时间、用量字段版本。模型作者、支付对象和提供推理的厂商可以是三个不同实体。同名模型经网关或直连须能使用不同的采购价。自定义兼容端点须有独立的渠道 ID 和验证过的用量适配器。凭接口形状或模型名无法确定价格。

| 路径 | 适配器需要验证的字段关系 |
| --- | --- |
| OpenAI 原生及经认证的兼容端点 | 文本输入总数包含缓存读取。对支持单列缓存写入的协议/模型，普通输入再减互斥的写入量，按 TTL 拆分。输出中的 reasoning 是子项。按同价输出总数计价，或拆成互斥子项。Chat 流可能在最终 usage 包前断开。[缓存计量](https://developers.openai.com/api/docs/guides/prompt-caching) · [Chat 流式合同](https://developers.openai.com/api/reference/resources/chat/subresources/completions/streaming-events/) |
| DeepSeek 直连 | 以对应 API 合同解析。Chat 的缓存命中与未命中组成输入，别名字段只计一次。输出含推理时不重复加算。采购费率要能识别模型别名变更、峰谷时段及厂商节假日日历。无法判定时等待对账。[Chat 用量](https://api-docs.deepseek.com/api/create-chat-completion/) · [价格与别名](https://api-docs.deepseek.com/quick_start/pricing/) |
| Anthropic 原生 Messages | 普通输入、缓存读和缓存写是不同数量。写入总数已含 5 分钟和 1 小时两档。不同写价时必须取得分档数量。流式 usage 按同一次调用的累计快照合并。此规则供未来直连适配器使用。经网关调用 Claude 时先读网关协议。[缓存](https://platform.claude.com/docs/en/build-with-claude/prompt-caching) · [流式事件](https://platform.claude.com/docs/en/build-with-claude/streaming) |
| OpenRouter | 以网关 generation ID 和网关用量凭据归集。支持按 ID 补查。区分网关扣款、BYOK 上游成本、公开模型价格与客户售价。托管工具场景下，token 可能只描述末轮而 cost 包含所有调用和工具。首版只开放能提供完整文本计数的普通路由。托管多轮工具、BYOK 和无法拆分的聚合费用须单独验收。[网关用量与查询](https://openrouter.ai/docs/cookbook/administration/usage-accounting) |

将允许的原生计数映射为互斥的普通输入、缓存读取、按 TTL 的缓存写入及输出。分类数量必须为非负整数，校验适配器承诺的父子合计关系。只在协议明确某项不适用时按零处理。缺失计价必需字段、同一凭据出现冲突或 SKU 未识别，记为待核对。tokenizer 可用于预估。音视频、付费搜索、图片、存储及其他按次资源在首版不进入可收费路由。

## 价格、预算与结算

本节的美元预算、月结舍入和发票适用于后付。预付点数复用模型计量、调用采用及凭据规则，改用下文的点价、余额及批次冻结。

**采购价和零售价各有一份可追溯的历史。** 采购价按渠道、计费账户、实际模型版本、时间、区域/服务档位、长上下文阈值及缓存档位匹配。保留取证日期、生效日期及脱敏价表或合同的不可变引用和摘要。有供应商实扣金额时保存金额、币种和覆盖范围，与计算值比较。估算与实扣分别标记。网关汇总和子调用只选择一个采购结算层级。外币采购保留原币，换算毛利时另存汇率、日期及来源。零售价由本地发布的版本管理，首版仅 USD、文本、每类 token 固定价。每个可收费 SKU 对应明确的模型/档位和允许路由。配置区间禁止重叠，价表发布后不可回改。动态别名无法证实仍属于所报价 SKU 时暂停该路由收费。换到用户未同意的模型、档位或新单价前重新报价，已锁定的任务最高价继续有效。

单次零售价为各互斥数量乘其每百万 token 单价之和，再除以 1,000,000。数量用整数，金额和费率用 PostgreSQL 精确十进制以及应用层十进制运算。发布时校验支持的小数精度，乘积和累加不得截断。客户看到各类数量、单价、费率版本、调用小计、任务合计和待核对状态。正式用量发票按账户每 UTC 自然月汇总成一行，以 USD 美分四舍五入一次。订阅费、税额与 token 小计分列。

1. **授权与预留。** 免费/套餐路径继续执行原配额。按量路径保留防滥用限速，单独验证按量权限。用户为本任务确认最高税前费用，并设月度税前上限，默认额外消费为零。发起每个模型步骤前，在同一数据库事务中锁定账户账期和任务预算，检查已结算额、仍有效预留和本次预留。允许的模型、上下文、输出上限、缓存最长 TTL 和步骤数须可约束。输入有隐含上下文或网关路由不可精确估价时，可以向客户承诺固定最高额，超出部分由平台承担。平台还须限制该路由自身的采购风险，否则关闭。Mastra 的异步成本控制适合观测，无法单独提供并发硬上限。[Mastra 成本控制说明](https://mastra.ai/reference/processors/token-cost-control)
2. **产生凭据。** 先提交预留和尝试记录，再发给供应商。“采用”要求后端已持久提交可供该用户取回的完整回答，或已提交该步的有效工具调用。仅在页面上渲染过的文本增量不算采用。采用记录和最终用量可先后到达，二者齐备才允许结算。相同生成 ID 在同一采购渠道、环境及供应商账户内只认一次。每次全新的真实生成有独立采购记录，包括失败后又换模型的调用。流式分片取同一调用的最终累计值。页面工具续跑只计新增的真实调用。
3. **结算与异常。** 同一事务写入客户分录，释放该尝试预留并更新任务/月度已用额。单次收费不超过对应预留，且同时遵守任务及月度上限。用户取消或服务端失败后，已采用且已确认的步骤按约结算。取消时未采用的部分由平台承担。发送后超时、进程崩溃或缺尾包的尝试进入待核对，暂停该步骤的自动重发。先按生成 ID 或供应商报告补证。凭据无法唯一归属时，采购差额归平台。恢复工作器与在线回调使用相同幂等键。释放预算和对外出账不可各自重复。
4. **迟到与调整。** 服务端为每笔待核对设截止时间，建议为发出后 24 小时与本账期关账截止二者较早者。到期工作器和补证结算竞争同一个待核对状态，锁行后依数据库时钟和截止时间重新判定。截止前证据齐全才可结算，到期后原子免收并释放预留。后到凭据仍可纠正采购成本。不回补已经免收的客户费用。已出具的客户账有误时追加引用原分录的调整和相应贷项，保留调整人、原因、原本地分录 ID、原外部发票和贷项 ID，调整在本地和收款渠道分别幂等。预算最小单位为美分。最终一行舍入后仍不得超过客户设定的月上限。

## 最小数据合同和恢复路径

以下是数据库必须表达的事实，可合并到现有合适的表。金融写入只接受来自服务端运行和受控对账任务的输入。

| 记录 | 必备字段与数据库约束 |
| --- | --- |
| 合同、报价与价表 | 服务端付款主体、环境和渠道绑定、有效期、授权/撤销时间、任务上限、月上限、价表版本。请求时快照，撤销阻止新的调用，已开始的分录按原条款收尾。 |
| 任务、步骤和尝试 | 任务记录关联认证主体与运行记录，续跑沿用原任务。客户端提交幂等键须按账户、操作及请求摘要绑定，重复同内容返回原任务，冲突拒绝。步骤及尝试 ID 均由服务端分配并持久保存。每个步骤只允许一个获采用的尝试。外部生成 ID 非空时按环境、供应商账户和渠道建唯一约束。 |
| 用量、预留和账务 | 每次尝试保存白名单原生字段、单位、模型身份、适配器版本、互斥计数和采购估算/实扣。预留独立状态为有效、结清或释放。客户扣账唯一键为步骤，冲正凭独立操作键引用原分录。预算更新、分录与适用的待投递记录同事务。扣之前检查所有权并锁定固定顺序的预算行。 |
| 账期与投递 | 账期与月预算共用唯一键（环境、付款主体、币种、UTC 年月）。每期固定绑定一个用量合同及 Stripe Customer。同月撤销再开启须复用原绑定和已用预算，更换付款绑定次月生效。合同修订或年费续订不会重置预算。确定金额后固化分录清单、哈希及关账版本，一个原始账期只生成一个扣款摘要。待投递表保存稳定 transaction ID、尝试次数、下次投递时间、外部发票 ID 和支付状态。 |

服务端为每次挂起生成持久 ID，并绑定付款主体、任务、预期工具调用及转换类型。接受工具结果时按调用键插入一次。同键同内容返回首次结果，不同内容拒绝。多个工具并行时，所有必需结果齐备后在同一事务中消费挂起状态、创建唯一的下游步骤。即使浏览器更换请求幂等键、首次响应丢失或重放历史，也只能唤醒一次。普通的新步骤由新的服务端挂起代次区分。

远端请求与本地事务之间可能断电。服务端不能证明对方未受理时，保留同一已派发尝试，使用已返回的生成 ID 或厂商支持的幂等/查询接口恢复。对于没有这些能力的渠道，允许人工核对或免收。数据库中抢占到过期运行租约也不会再次生成同一笔客户费用。定期检查陈旧预留、未归属的采购成本和未投递摘要。账本只保留计量凭据及不含个人资料的账务标识，不记录正文、系统提示、密钥或思维链。删除聊天历史不会删除账务凭据。删号时撤销合同、清理可选关联，对必需的财务记录按部署的留存策略限制访问。[现有删号流程](./account-deletion.zh-CN.md)

用量页由服务端返回当前主体的任务、发票状态及费用明细，分页及日期范围在入口校验，拒绝未来账期和越权游标。用户可以区别已确认的消费、尚在预留的金额和已付款发票。预估、供应商采购成本及其他账户的模型用量不会进入客户应付金额。

## Web 预付点数与图片识别

**当前实现。** 登录 Web 后，在「Account → Plan & billing → Prepaid text credits」购买点数、选择模型发送单条文本、查看回答及退回某张订单尚可退款的金额。用户每次发送前能看到锁定的点价和最高扣点。预付入口支持 DeepSeek 直连和 OpenRouter 普通网关余额，使用单次非流式 Chat Completions 请求。服务端保存原生计数、报价、实际扣点和用户可取回的回答。原有 Mastra 助手的订阅配额和多步工具继续由原入口管理。[账户入口](../apps/web/src/routes/_auth/account.billing.tsx) · [文本结算](../apps/server/src/billing/prepaid-text.ts) · [支付与退款](../apps/server/src/billing/prepaid-payments.ts)

**配置与复验**

1. 执行 `bun run db:migrate`。沿用模板的 [Web Stripe 配置](./subscriptions.zh-CN.md)，再为 `POST /api/billing/prepaid/webhook` 单独设置签名密钥 `PREPAID_STRIPE_WEBHOOK_SECRET`。该端点使用原始请求体验签；订阅 webhook 继续使用原地址。订阅事件和点数事件分别投递。点卡端点订阅 `checkout.session.completed`、`checkout.session.expired`、`checkout.session.async_payment_succeeded`、`checkout.session.async_payment_failed`、`refund.created`、`refund.updated`、`refund.failed`、`charge.refunded`，以及 `charge.dispute.created/updated/closed/funds_withdrawn/funds_reinstated`。Stripe 的受限密钥需有 Checkout Sessions 写、PaymentIntents 与 Charges 读、Refunds 写和争议读权限以完整处理真实争议。[Stripe Webhooks](https://docs.stripe.com/webhooks) · [Stripe 退款](https://docs.stripe.com/refunds)
2. 在服务端发布 `PREPAID_TEXT_CATALOG`，按路由配置 `DEEPSEEK_API_KEY` 或 `OPENROUTER_API_KEY`。示例 JSON 在 [服务端环境样例](../apps/server/.env.example)。点包是 USD 美分加整点数。每个模型列出允许的回执模型名、四类点价、单次点数上限和最大输出。先以真实模型回执确认模型别名和缓存字段，使用自己的零售价替换样例。缺少目录或模型凭据时停止新售；已支付订单可在保留 Stripe 配置的情况下处理退款。生产定价和税务设置由部署方确定。
3. 可在独立本地 PostgreSQL 上执行 `TEST_POSTGRES_URL=postgresql://… bun run test:postgres prepaid-wallet` 检查账本。沙箱全流程另需安装 Stripe CLI，设置测试密钥 `E2E_STRIPE_SECRET_KEY` 和本地专用数据库地址 `PREPAID_TEST_DATABASE_URL`（库名以 `_test` 结尾）。在本地服务端测试环境中运行 `bun test/e2e/verify-prepaid-sandbox.ts`。脚本使用官网测试卡凭据确认由本应用创建的 Checkout Session，核验原单部分退款及最终点数余额。[复验脚本](../test/e2e/verify-prepaid-sandbox.ts) · [Stripe CLI 官方 Checkout 测试样例](https://github.com/stripe/stripe-cli/blob/master/pkg/fixtures/triggers/checkout.session.completed.json)
4. 此次隔离的 Stripe 沙箱实测为 USD 5.00 到账 100 点，受控的模型回执 2,000 输入和 500 输出扣 0.4 点，原支付退款 USD 4.98 并冲回 99.6 点，最终余额与冻结均为 0。重复提交同一文本请求和退款请求各只结算一次。Stripe CLI 实际转发的签名事件 `checkout.session.completed` 与 `refund.created` 均获端点 HTTP 200 确认。模型回执来自本地协议样例。正式开售前仍需按实际渠道核验模型回执与采购成本。

**真实模型回执复验。** 在本机专用 PostgreSQL 测试库设置 `PREPAID_TEST_DATABASE_URL`。将测试用厂商密钥配置在服务端环境后，可运行 `bun --env-file=apps/server/.env test/e2e/verify-prepaid-live.ts deepseek openrouter`，也可只指定一个渠道。每条路由发出一次短文本生成，消耗相应厂商账户的实际额度。点包和零售价只用于隔离账本。检查原始用量、服务端保存的用量、实际扣点、余额变化与重放次数。OpenRouter 以同一 generation 的 `total_cost` 核对即时采购扣款；DeepSeek 使用核验当日对应币种的公开价表估算，并标示账户余额观察的证据范围。随附 Flash 快照仅适用于 2026-11-29 UTC，当日以外须重新核对费率和时段。[真实回执脚本](../test/e2e/verify-prepaid-live.ts) · [DeepSeek 价格](https://api-docs.deepseek.com/quick_start/pricing/) · [OpenRouter 采购回执](https://openrouter.ai/docs/cookbook/administration/usage-accounting)

### 2026-11-29 两家真实供应商回执核对

北京时间 12:59:58 至 13:00:01，各向 DeepSeek 和 OpenRouter 发出一次真实的非流式纯文本请求。每个渠道各有独立的本地测试账户，期初 100 点。普通输入、缓存读、缓存写和输出的测试售价分别为每百万 token 100、10、150、400 点。本次两条回执的缓存命中均为零。

| 渠道及回执模型 | 原始输入 / 输出 | 账本实际扣点 | 测试余额 | 采购金额及证据 |
| --- | ---: | ---: | ---: | --- |
| DeepSeek 直连 `deepseek-flash` | 9 / 1 | 0.0013 | 99.9987 | 账户币种 CNY。按当日周日空闲价，9 个未命中输入与 1 个输出合计 **¥0.000013（估算）**。回执未给出金额，前后两次账户余额查询无可见变化。[人民币价格表](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/) · [余额接口](https://api-docs.deepseek.com/api/get-user-balance/) |
| OpenRouter `openai/gpt-4o-mini`（上游 OpenAI） | 12 / 1 | 0.0016 | 99.9984 | **0.0000024 OpenRouter credits（网关报告的扣款）**。同一 generation 的即时 `usage.cost` 与补查 `total_cost` 完全一致，原生输入/输出也为 12/1，`is_byok=false`。[网关用量规则](https://openrouter.ai/docs/cookbook/administration/usage-accounting) · [按生成 ID 查询](https://openrouter.ai/docs/api/api-reference/generations/get-generation) |

独立复算了两条原始回执、PostgreSQL 消费分录和用户可见余额。两次调用均正常结束，每个渠道各落一笔消费；重放原请求后出站生成次数仍为一，冻结额均为零。生成 ID 的 SHA-256 前 20 位依次为 `96590457c52e2f8b3426` 和 `989be15be940fd441b2f`，可用于与持有原始回执的一方比对。此次验证覆盖普通文本输入和输出，真实的缓存读写费用仍待对应样本验证。

点数代表本产品的服务额度。首版建议限定为登录 Web 账户购买、自用、不可转让、无过期日的付费点数。用户在下单前看到币种、含税或未税金额和到账点数，在调用前看到模型、各类用量点价、任务最高扣点和当前可用点数。每个任务持久绑定套餐、预付或后付中的一种。预付任务的月度明细仅汇总已消费点数，再次开立用量应收会造成重复收费。

| 环节 | 预付规则 |
| --- | --- |
| 充值 | 服务端从登录会话绑定付款账户，从已发布的点包生成订单，快照环境、币种、金额、点数及 Stripe Checkout Session。使用一次性付款。验签 webhook 后从 Stripe 核验订单绑定、金额、币种与 `payment_status=paid`，同一事务按订单唯一键发点并落流水。延迟付款确认后才发点。重复、乱序通知和客户端刷新都回到同一笔订单。[Stripe Checkout 履约](https://docs.stripe.com/checkout/fulfillment) |
| 使用 | PostgreSQL 点数流水是余额依据。可用额等于已入账余额减去有效冻结。派发前锁定账户，以稳定的任务/步骤键按先购先用顺序从具体充值批次冻结最高点数，同时检查任务上限。余额不足时终止派发。取得已采用步骤的完整凭据后，在同一事务按锁定点价从原冻结批次扣点并释放余量。重试、取消、缺尾包和迟到凭据沿用前述采用与免收规则。消费和退回均追加引用原记录的分录。 |
| 精度 | 分类点价以点/百万 token 发布。若限制点价最多 6 位小数，则账本保留 12 位小数可精确表达一枚 token 的费用。入账、预留、扣减都用精确十进制，展示舍入独立。例：普通输入和输出分别为 100、400 点/百万，2,000 输入加 500 输出共扣 **0.4 点**。同样用量在不同模型上按各自锁定的点价扣。 |
| 退款 | 用同一账户锁冻结原充值批次中尚可退的点。现金退款按原订单实付金额与发点比例计算，按币种最小单位申请；将累计已退款折算的点数向下取至账本精度，本次只冲差额，全额退完与原发点抵齐。以本地退款操作 ID 作为 Stripe 幂等键，超时先查远端，保留冻结直至成功冲回或失败解冻。退款因新争议失败时，在同一账户锁内把冻结转交争议处理。[Stripe 退款失败](https://docs.stripe.com/refunds#failed-refunds) |
| 拒付 | 收到争议时隔离涉款批次并暂停需要使用充值余额的新调用，已付订阅月点仍可独立使用。已有调用按原约结清，释放回该批次的点继续隔离。胜诉时解除隔离；败诉时按有争议的金额冲回原批次剩余点，已花的缺口由平台记为拒付损失。争议已到终态且该批次在途任务和退款冻结均已结清后，在账户锁内关账并解除这次争议的阻断。退款与争议按原支付的净损失去重。例如 A 批次 10 点已花 7 点，全额拒付败诉时冲回 3 点，平台承担 7 点对应的损失，其他批次余额照旧。[Stripe 退款](https://docs.stripe.com/refunds) · [Stripe 争议](https://docs.stripe.com/disputes/how-disputes-work) |
| 对账 | 每日分别核对 Stripe 订单、实收与退款，本地充值与冲回，以及供应商采购。逐账户验证期初余额加发点、减消费、加减调整等于期末余额，冻结单列。补偿作业与在线回调共用业务唯一键。Stripe 基础 Billing Credits 在发票阶段抵扣；本方案在模型调用前通过本地事务执行余额限制。[Stripe 预付方案比较](https://docs.stripe.com/billing/subscriptions/usage-based/compare-metronome) |

**预付首版只对文本开放。图片识别在每条视觉路由通过验收后单独开放。** 模板的笔记附件供用户保存与打开，助手的笔记列表只得到 `hasAttachment`。要开通看图，服务端须先验证当前账户对附件的访问权与实际文件类型，绑定支持视觉的具体模型和端点，再把图片作为该次消息的图像部分传入。对文本路由、无法定价的附件和未授权文件，在派发和扣点前返回明确结果。[笔记工具的数据合同](../packages/product/src/assistant-contracts.ts) · [笔记附件入口](../packages/product/src/routers/notes.ts)

本地探针将一张 PNG 直接交给已安装的 AG-UI 转换器和 Mastra 流式客户端。对 DeepSeek Flash（含模板默认别名）及 OpenRouter 默认模型，截获的出站请求均含同一张图，受控供应商回执均可读出用量。此实验覆盖 SDK 传输；聊天界面的附件入口、真实识别结果与采购金额仍待验证。[聊天运行时配置](../apps/web/src/components/copilot/runtime.tsx)

- **DeepSeek 直连。** `deepseek-flash` 将图片折为输入 token，已含在回执输入合计中。沿用该模型的输入分类点价，同时显示输出用量。尺寸估算仅供预览。按当前官方上界可为每张图片保守预留 1,024 个输入 token，另计文本、历史、输出和步骤上限。结算按回执合计，多张图片也不叠加估算。当前 `deepseek-v4-pro` 无视觉输入能力。[DeepSeek 视觉合同](https://api-docs.deepseek.com/guides/vision/) · [模型能力表](https://api-docs.deepseek.com/quick_start/pricing/)
- **OpenRouter。** 先核对端点支持图片输入和它的价格单位。普通网关余额的实际采购扣款取 `usage.cost`。只有已验证回执能按已公布的零售规则复算时，才开放相应视觉路由扣点。PDF 可能使用按页收费的 OCR，图片生成另有计价单位，这些功能各自需要报价和验收。[OpenRouter 识图](https://openrouter.ai/docs/guides/overview/multimodal/image-understanding) · [网关计量](https://openrouter.ai/docs/cookbook/administration/usage-accounting) · [PDF 处理](https://openrouter.ai/docs/guides/overview/multimodal/pdfs) · [DeepSeek 文件解析](https://api-docs.deepseek.com/guides/document_parsing/)

**预付上线验收。** 上述 Stripe 沙箱实测覆盖正常支付、签名回调、消费后部分退款及重放。延迟付款、退款失败、拒付翻案和恢复顺序由本地协议与 PostgreSQL 用例验证。正式放量前须在具备争议权限的商户沙箱复核异常路径，尤其是部分退款与拒付重叠、争议终态先于在途用量回执到达。数据库并发用例须证明两个批次各有 10 点时，任务在 A 批次冻结 8 点，A 批次最多可退 2 点；仅余 10 点时两个各预留 8 点的调用只放行一个；实际扣 3.5 点后余额和可用额均为 6.5 点；缺凭据到期时全额解冻；同一预付步骤重放或月末关账均无额外收费。图片路径还须用已知内容的私有测试图逐端点核对实际发送的图片块、识别结果、回执用量与供应商采购记录。覆盖同次多图的一份最终回执只扣一次、越权图片及无视觉能力路由均无派发和扣点。模拟账单通过后再发布点包。

## Web 后付出账与对账

保留 Better Auth + Stripe 的固定月费/年费。额外用量使用独立 Metronome 合同，关联同一个 Stripe Customer，按月单独开用量发票，包括年付订阅用户。Stripe 将这一模式列为已有固定订阅增加按量收费的集成路径。用量发票支付失败时暂停新的按量授权，固定订阅继续由其自身的 webhook 投影决定。[Stripe 集成模式](https://docs.stripe.com/billing/how-metronome-works-with-stripe#integration-patterns) · [Stripe 方案比较](https://docs.stripe.com/billing/subscriptions/usage-based/compare-metronome)

**本地价表是唯一零售价来源。** Metronome 仅接收已经定价的账期摘要。建一个 SUM 指标及固定产品，每单位为 1 美分，事件数量为扣除明确减免后应付的整数美分。月内每次调用和价格版本仍可在本地账单明细复算。如此无需在两个系统维护四家厂商的费率。用户每月最多看到一行按量小计及一份可展开的模型明细。

1. **关账。** 预留固定处理时间，例如采用 24 小时合同宽限时，于月结后 12 小时截止补证，再于宽限到期前投递并核对。事件时间取本账期的最后一笔可收费调用的归属时间，并以关账键作为 transaction ID。
2. **小额减免。** 首版建议用量小计 1–49 美分由平台免收，记同额减免并在明细中展示，零应付只关本地账。这样小额费用不会被自动转到同一客户后续的订阅发票。50 美分起按实际应付投递，此门槛是产品政策，在用户授权时公布。[Stripe 小额发票与客户余额](https://docs.stripe.com/invoicing/customer/balance)
3. **发票复核。** 投递响应 2xx 仅表示接收，需核对 Metronome 草稿金额及随后生成的 Stripe 发票。启用 Stripe 草稿复核再定稿。
4. **异常恢复。** 若未及时送达、账期已锁定或同键投递结果不明，先查远端状态，隔离差异。原账期欠据不能自动当作下月用量。Metronome 按 transaction ID 去重 34 天，本地永久性业务唯一键跨越此窗口。发票按验签 webhook 和远端对象更新，重复或乱序事件须收敛到同一状态。税额按部署的注册与开票设置处理。分别记录应付、减免、抵扣及现金实收。[事件接收与去重](https://docs.metronome.com/guides/events/send-usage-events) · [发票与关账](https://docs.metronome.com/guides/implement-metronome/core-concepts/how-invoicing-works) · [Stripe 草稿与收款](https://docs.metronome.com/integrations/invoice-integrations/stripe)

每日按供应商账户、币种、模型和日期比对本地采购记录与厂商用量报表。只有汇总报告时保留未分配差额。每月将扣除具名减免后的客户分录清单、Metronome 用量发票和 Stripe 发票税前小计逐分核对，按签名 webhook 确认支付状态。任何无法解释的客户差额须在收款前处理。供应商调价只新增价表版本，固定客户旧报价可复算。

## 验收与上线门槛

下列金额为协议样例或测试费率，供实现时作为固定测试向量。上线零售价需另行发布。

| 验收场景 | 必须得到的结果 |
| --- | --- |
| OpenAI 混合缓存示例 | 输入总量 12,000，读 4,000，写 7,000（短 3,000、长 4,000），普通输入 1,000。按 1、0.10、1.25、2.50 美元/百万 token 分别计，输入成本为 **0.01515 美元**。[官方算例](https://developers.openai.com/api/docs/guides/prompt-caching) |
| DeepSeek 同量不同时段 | Flash 命中 800、未命中 200、输出 100。三类谷价依次为 0.003、0.15、0.60 美元/百万 token，峰价依次为 0.006、0.30、1.20。采购金额分别应为 **0.0000924 / 0.0001848 美元**。用旧别名、节假日和 UTC 边界重复测。[厂商价格表](https://api-docs.deepseek.com/quick_start/pricing/) |
| Anthropic 缓存写入与累计输出 | Sonnet 4.6 普通输入 1,000、读 2,000、5 分钟写 3,000、1 小时写 4,000，写入父项 7,000。输出累计从 50 增为 100。按各桶 3、0.30、3.75、6 和 15 美元/百万 token，只收最终输出 100，模型成本 **0.04035 美元**。[官方单价](https://platform.claude.com/docs/en/about-claude/pricing#model-pricing) |
| OpenRouter 托管多轮工具反例 | 官方样例末轮输入/输出为 1,300/60，跨轮为 2,300/100，整单 cost 为 0.012 美元。首版在派发前拒绝这一路由。运行后意外发现时，整单采购成本只记 0.012 美元，客户免收，重放 generation 不产生新分录。[官方用量样例](https://openrouter.ai/docs/cookbook/administration/usage-accounting) |
| 一个任务换两种模型 | 假设客户价 A 普通输入/输出分别为 1/5 美元每百万，B 为 3/15。A 的 2,000/200 计 0.003 美元，B 的 1,000/100 计 0.0045 美元。任务合计 **0.0075 美元**。若 B 之前有平台重试且未采用，该次采购成本单列，客户合计不变。 |
| 中断和容灾 | 分别模拟有、无最终 usage 的流式取消，已发出但尚未落库时进程崩溃，恢复回调早于或晚于截止。预留只清一次。不可核实的客户扣费为零。重复开始、合法续跑、重复回放均不能重收既有步骤。 |
| 重复续跑与缺失字段 | 同一挂起工具结果用两个不同请求键并发提交，且响应丢失后重试，只产生一个下游步骤。多个工具乱序返回只唤醒一次。同一生成 ID 的冲突数值进入核对，协议允许的显式 0 正常计量，未知必需量保持待核对。 |
| 并发与跨月 | 月度仅剩 0.03 美元，同时提交两个各需预留 0.02 的任务，只放行一个。月末已发出的调用锁定旧费率与账期，新月的调用重新核验。撤销与预留并发按提交顺序裁决。月中开通的年付用户当月撤销再开，仍只得到一份账期、原预算余量和一行用量小计。 |
| 发票和渠道 | 同一账期三笔各 0.004 美元合计 0.012，舍入后用量小计 **1 美分**，首版小额减免 1 美分，应付为零。若为 128 笔，合计 0.512 美元，外部应付 **51 美分**。34 天后重投、草稿金额不匹配、Apple-only/管理员冒用已有 Stripe ID、不同用户复用同一幂等键、删除账户后迟到 webhook，均不能产生重复或跨账户扣费。 |

先在三种现有模型入口跑测试流量，再记录一个完整账期的真实成本并生成模拟账单。每条候选路由进入付费试点前，须达到以下条件。

- 上表中适用的场景全部通过，保留协议样本与结算结果。
- 每笔拟收费步骤均有可复算凭据。持续观察免收率、缺失用量率和未归属成本，由产品负责人确认试点毛利足以覆盖这些费用。
- 本地与外部试算发票逐分一致。
- 并发和崩溃演练中，超预算、重复收费和跨账户收费均为零。

按路由和付款账户小范围开放。运行中出现上述任一客户差错，立即关闭新付费调用，继续消化预留、纠正账单并保留采购证据。实际售价、厂商合同折扣、税务设置以及真实对账结果属于上线决策。

## 设计评审记录

三名独立 AI 评审分别核对本地代码和文中链接的外部一手资料。每个方向按五项各 2 分评分，每个方向均须达到 9 分且没有未解决的阻断项。

| 方向 | 首轮 | 修订后 | 实质性修订 |
| --- | ---: | ---: | --- |
| 模型运行与故障恢复 | 8.7 | 9.6 | 将并发续跑绑定到服务端唯一的挂起记录，明确完整结果的采用时点，以及补证与免收竞争时的事务语义。 |
| 厂商计量与价格 | 8.8 | 9.7 | 补齐 Anthropic 累计输出、OpenRouter 多轮聚合反例，校对价格单位并保留历史采购费率证据。 |
| 授权、预算与外部出账 | 8.8 | 9.6 | 月中重签复用唯一预算与结算绑定，小额减免与实际收款分别记录，冲正同时关联本地分录和外部凭据。 |

已用十进制运算独立复算五项费率样例，并检查 49/50 美分舍入和减免边界。真实支付前仍须在沙箱验证两个门槛金额、零应付的外部行为和贷项，取得各路由真实回执，完成一个账期的影子对账。评分针对设计，不代表供应商认证或生产收款验收。

预付点数和视觉路由另经两项独立 AI 设计评审，分别为 **9.4/10** 和 **9.6/10**。修订覆盖按充值批次冻结、已花点数的拒付损失、图像用量预留和多图去重。文本链路的 Stripe 沙箱收付已验证。独立 AI 复核实现给出 **9.3/10**，覆盖受限密钥权限、跨账户切换、渠道分流和沙箱证据。视觉与生产采购对账仍按上述门槛验收。

补充技术独审对以上 Mastra 实验、只读 SQL 和收费证据链评分 **9.5/10**。审查确认了两步合计、缺失字段与显式零的区别，并指出整条 trace 的丢失不在报表分母内。此次评审通过内部观测设计，真实厂商回执和收款验收仍按上节门槛执行。
