# Mastra + CopilotKit 助手

[English](ai-assistant.md) | **简体中文**

> 模板助手帮助已登录用户查看和起草自己的笔记。

## 架构

```text
signed-in React user
  → floating Northwind AI orb
  → responsive CopilotKit Sidebar sidecar (multi-route client, credentials included)
  → existing Hono API /api/copilotkit/*
  → CopilotRuntime v2
  → @ag-ui/mastra local agent bridge
  → Mastra agent + notes tools + notes-workflow skill
  → user-scoped notes repository + selected Mastra model provider
  → PostgreSQL schema: mastra
      ├─ Mastra threads, messages, and traces
      └─ AG-UI runs and append-only protocol events
```

不存在第二个 AI 服务。运行时由现有的 Bun/Hono 进程承载，现有的 PostgreSQL 连接池与
`PostgresStore` 共用。CopilotKit 使用其多路由（multi-route）AG-UI 传输；UI 显式选择
`assistant`。

### 会话历史契约

历史承担三项刻意分离的职责：

1. **会话历史** —— Mastra Memory 保存线程及其中的消息。
2. **模型上下文** —— 笔记助手将 Mastra Memory 的 `lastMessages` 设为 16，并关闭语义召回。
3. **UI 回放投影** —— 只追加的 AG-UI run/事件在重连后重现流式输出、工具、中断和终止状态。它们是
   传输状态，而不是额外的模型记忆来源。

这遵循 Mastra 的[消息历史模型](https://mastra.ai/docs/memory/message-history)与 AG-UI 的
[事件协议](https://docs.ag-ui.com/concepts/events)：持久化的消息回答“说了什么”，而有序的生命周期
事件回答“这次 run 应当如何渲染和恢复”。

服务端从 Better Auth 会话取得 `resourceId`，并按登录用户和线程限定 AG-UI 回放范围。

删除会话是一项硬删除、限定于所有者的生命周期操作：API 先删除其派生的 AG-UI run/事件（事件随 run
级联删除），然后调用 Mastra `memory.deleteThread()` 删除线程及消息。正在运行的
run 返回 `409`；如果存储暂时不可用，清理可以重试。归档（archive）有意不作为删除的别名——只有当产品
提供真正的恢复生命周期时，才会加入归档/恢复状态。

服务端锁文件中的版本为 Mastra Core 1.86.0、`@ag-ui/mastra` 2.1.0、AG-UI Core/Client 1.0.5
和 CopilotKit Runtime 1.90.2。适配器在每次运行和恢复时复制服务端的请求上下文。产品通过
`runGuidance: false` 将助手指令保留在服务端。

## 笔记工作流 skill

笔记助手通过 Mastra 的 `Agent.skills` 注册了一个只包含操作说明的 skill。纳入版本控制的 Markdown
文件保存名称、描述和正文，服务端构建时将它作为文本打包。模型先看到目录条目，遇到笔记相关请求时
可以调用 `skill` 加载正文。这项注册无需配置 Mastra workspace 或文件系统工具。[笔记工作流](../apps/server/src/product/skills/notes-workflow/SKILL.md) · [产品助手](../apps/server/src/product/index.ts) · [Mastra agent skills](https://mastra.ai/docs/skills) · [Agent Skills 规范](https://agentskills.io/specification)

新增只包含操作说明的技能时，在 `apps/server/src/product/skills/<name>/SKILL.md` 中把
`name` 设为目录名，用 `description` 说明它适用于哪些请求。在产品助手里以文本形式导入 Markdown，
把 `bundledSkill("<name>", markdown)` 加入 `skills` 数组。注册时会先通过 Mastra 校验文件。[注册函数](../apps/server/src/mastra/bundled-skill.ts)

- 查看笔记时，`listNotes` 根据登录用户的身份查询其最近的笔记，按创建时间倒序返回标题、短摘录和附件标记。
- 创建笔记时，`createNote` 展示草稿。点击 **Save note** 才会调用需要认证的 `notes.create`。
  点击 **Discard** 会放弃草稿。工具返回 `ok: true` 后，助手才可报告保存成功。[笔记工具界面](../apps/web/src/product/notes/assistant.tsx) · [笔记 API](../packages/product/src/routers/notes.ts)

## 已实现的能力

- 通过 `@ag-ui/mastra` 实现完整的 AG-UI 桥接：run、流式文本、工具、状态、中断、停止和重连的生命周期
  都保留在 CopilotKit 协议原生的多路由传输上。内部推理被有意排除在产品流之外（见下文“安全”）。
- 已登录的 Web Shell 先解析 Assistant Usage，再懒加载 `CopilotSidebar`。用户通过一个上下文相关的
  悬浮球打开它。桌面端宽度为 360–520px（默认 420px），可通过指针或键盘调整并在本地持久化；在 1100px
  以下，同一界面变为全屏对话框，带有焦点捕获、Escape 关闭和背景 inert。
- 可见的运行阶段只从当前 AG-UI run 的事件中归约得出。回放历史中的事件不会触发当前运行的状态提示。阶段提示在第一段可见文本或匹配的终止
  事件出现时消失。没有计时器、百分比或合成的进度状态。
- Mastra Observability 将模型和工具调用的 trace 导出到 PostgreSQL。
- 模型选择支持原生 DeepSeek、OpenRouter 网关以及现有的 OpenAI 兼容路径，无需额外的提供商 SDK，也没有
  隐式故障转移。
- 已完成和进行中的 AG-UI 事件都是只追加的，可在重连或跨 API 实例时回放。可续期的 PostgreSQL 租约保证
  每个线程只有一个活跃 run，传播停止信号，并将过期的、由进程持有的 run 终结为 interrupted。
- 每个已登录用户都可以打开 sidecar 内的 History 抽屉，每次分页加载 20 个属于自己的 Mastra 线程，恢复
  完整的 AG-UI 流，或开始一个延迟创建的会话。第一个完成的回答会根据第一条用户消息保存一个规范化的
  标题；不会调用模型生成标题。
- 服务端用 Zod 校验应用请求上下文。浏览器提供当前页面路径，服务端从登录会话取得访问笔记时使用的资源 ID。
- 访问权限在服务端解析为 Admin、Stripe 订阅或 Free。Admin 账号获得 Pro 限额，但不会生成合成的订阅；
  订阅账号仅依据 webhook 同步的投影进行授权。每个逻辑用户请求在产生模型开销之前预留其五分钟桶和
  UTC 日桶，并在交接失败、取消或失败时退还两者。经过验证的前端工具后续请求会延续该请求，而不会消耗
  第二个配额单位。

## 安全与产品边界

- 每个运行时请求都需要有效的 Better Auth 会话。
- Runner 存储 key 是按已认证用户命名空间隔离的不可逆哈希。PostgreSQL 租约保证每个线程串行只有一个 run，
  跨实例传播停止请求，并在进程丢失后恢复未完成的流。通用的本地线程列表与清空端点不对外暴露。
- Authorization、Cookie 以及所有 `x-*` 请求头在模型转发边界处被拒绝。
- DeepSeek thinking 在提供商边界处被禁用。来自任何提供商的 reasoning/thinking AG-UI 事件，在投递到
  浏览器和持久化聊天事件之前都会被过滤；经过验证的产品阶段提示取代了私有的思维链。
- CopilotKit 匿名遥测已禁用；产品 trace 保留在配置的 Mastra 存储中。
- 提供商 API key 只来自 API 进程的环境变量。它们绝不会进入产品数据库、AG-UI 状态、Mastra
  RequestContext、trace 元数据、日志、Web bundle 或响应。
- 面向客户端的通用 memory 代理路由已禁用。
- `GET /api/assistant/threads`、`PATCH /api/assistant/threads/:threadId` 和
  `DELETE /api/assistant/threads/:threadId` 需要认证，会依据会话用户过滤或校验 Mastra `resourceId`，
  对他人的线程返回 404，并只暴露经过清理的线程 DTO。删除还会清除对应用户范围的 AG-UI 回放投影。
  搜索与归档不对外暴露。

## 用量配置

Free / Pro 限额在 Admin → Settings（`/admin/config`）中维护，带有持久化快照和变更前/后的审计历史。新
请求读取最新的限额；正在运行的请求保留其原始预留，现有用量也绝不会因设置变更而被重置。参见
[配置归属与迁移](./configuration.zh-CN.md)。提供商、模型和凭据属于部署配置。

## 提供商配置

提供商选择、模型 id 和凭据属于服务端部署配置。产品内没有凭据编辑器，也没有运行时数据库覆盖。将所选
提供商的 key 放入 Dokploy 或其他部署密钥存储中，并只注入到 API 进程：

```dotenv
# Direct DeepSeek
COPILOT_MODEL_PROVIDER=deepseek
COPILOT_MODEL=deepseek-v4-flash
DEEPSEEK_API_KEY=sk-...

# Or OpenRouter; model is the upstream provider/model id
# COPILOT_MODEL_PROVIDER=openrouter
# COPILOT_MODEL=openai/gpt-5-mini
# OPENROUTER_API_KEY=sk-or-v1-...

# Or retain the existing OpenAI-compatible path
# COPILOT_MODEL_PROVIDER=openai-compatible
# COPILOT_MODEL=gpt-5-mini
# LLM_API_KEY=sk-...
# LLM_BASE_URL=https://example.com/v1
```

`COPILOT_MODEL` 也接受完整的 Mastra id，例如 `deepseek/deepseek-v4-flash` 或
`openrouter/deepseek/deepseek-v4-flash`。提供商选择是显式的：绝不会把另一个提供商的凭据用作回退。笔记助手需要支持工具调用的模型。更改之前，请先
查看 Mastra 当前的 [DeepSeek models](https://mastra.ai/models/providers/deepseek) 和
[OpenRouter gateway](https://mastra.ai/models/gateways/openrouter) 注册表。

## 安装配置

1. 在 `apps/server/.env` 或 Dokploy 部署密钥中配置 `COPILOT_MODEL_PROVIDER`、可选的 `COPILOT_MODEL`
   以及对应的凭据。
2. 先应用已审核的数据库迁移，再应用 Mastra 自有的 schema：

   ```bash
   bun run db:migrate
   ```

对于 Dokploy，将这些值放入被忽略的 `.env.dokploy.local` 部署密钥文件，然后重新运行
`bun run scripts/dokploy-provision.ts`。只有 API 容器会收到所选提供商的 key；迁移、数据采集和 Web 容器
都不会收到。

## 轮换

创建新的提供商 key，更新 API 部署密钥，重新部署 API，验证 `/readyz` 和一次真实的助手请求，然后在提供商
处吊销旧 key。更换提供商/模型也走同样的重新部署路径。有意不提供热数据库覆盖或静默回退。

发布迁移执行器会先创建 AG-UI 事件表，然后在 API 部署之前创建或更新 Mastra 自有的表。运行时存储使用
`disableInit: true`，因此 API 从不执行 DDL。`/readyz` 要求两个存储层以及所选的模型配置均就绪；其响应只
报告非机密的提供商 id 和模型 id。

## 运维检查

- `/internal/metrics` 暴露 `app_copilot_configured`，不包含凭据值。
- CopilotKit runner 使用共享的 PostgreSQL 连接池；它不会创建 SQLite 文件，也不会让 API 容器变得有状态。
  进行中的事件会在租约完成之前持久化，以便另一个 API 实例可以回放它们。
- 在共享 PostgreSQL 连接池关闭之前会等待 Mastra 关闭完成，从而确保缓冲的 trace 被刷出。
- 未认证的 `/api/copilotkit/*` 请求必须返回 `401`。
- 当所选的环境配置缺失或不一致时，运行时以 `503` 失败关闭（fail closed），且不会暴露任何凭据材料。

部署策略遵循 OWASP 关于最小权限和密钥生命周期管理的指南：
[Secrets Management Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Secrets_Management_Cheat_Sheet.html)。
