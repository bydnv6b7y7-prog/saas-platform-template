# 账号删除

[English](account-deletion.md) | **简体中文**

更新于：2026-12-12。实现 App Store 审核指南 5.1.1(v)：支持创建账号的 App 必须允许用户删除其账号。

## 契约

| | |
| --- | --- |
| 端点 | `POST /api/auth/account/delete`（Better Auth 插件 `account-deletion`，`packages/auth/src/account-deletion.ts`） |
| 请求体 | `{ "email": "<account email>" }` —— 由服务端去除首尾空白并转为小写 |
| 认证 | Cookie 会话（`sessionMiddleware`）；适用 Better Auth 的 origin/CSRF 检查 |
| 身份确认 | 输入的邮箱必须与会话用户的邮箱一致，否则返回 `400 EMAIL_CONFIRMATION_MISMATCH`。客户端的“输入你的邮箱”对话框只是 UX，不是安全边界 |
| 限流 | 每个客户端 5 次请求 / 60 s |
| 响应 | `{ "success": true, "scheduled": 1, "unconfirmed": 0 }`，同时清除会话 cookie（`Cache-Control: no-store`） |
| 与 Admin 一致 | `/admin/remove-user` 运行同一套例程（`createAdminAccess(…, { onDeleteUser })`）；省略该选项时保留原有行为 |
| Web UI | `/account/delete`（账号菜单 → Delete account）——同时也是原生 iOS App 的深链接目标 |

## 语义

`success` 表示本地账号已硬删除。上表的两个数字仅为示例。`scheduled` 是本次已确认期末停续的 Stripe 订阅数量，`unconfirmed` 是仍需确认的银行卡订阅或 Checkout 数量。二者均不包括 Apple、PostHog 和助手清理。代登会话不能删号。

1. 在同一数据库事务中锁定账号、复查身份和权限，读取订阅并写入受限的 `cleanup_review`。删除邮箱验证记录、配额哈希记录、由该用户发起的代登会话和用户行。后台操作在同一事务写成功审计。提交失败时不调用外部服务。
2. 提交后逐笔请求银行卡期末停续，执行已注册的助手清理钩子，按配置请求删除 PostHog 人员及关联事件。外部服务失败不会撤销本地删除。未确认事项进入 Operations，邮件尽力发送。自助删除同时清除会话 cookie。
3. 删除权限需成对配置 `POSTHOG_PERSONAL_API_KEY` 和 `POSTHOG_PROJECT_ID`。项目采集 token 和只读报表密钥均不能代替删除凭据。请求获受理后最早在 24 小时复核 UUID、完成时间与身份是否重建。
4. 定期执行 `bun run admin:review-cleanup` 只读核验远端，更新本地结果。完成后清除直接引用，已完成待办保留 30 天。未完成待办超过 30 天后清除敏感引用并标为过期，仍须人工处理。助手异常由受限人员核实。详见[运营与恢复](./admin-implementation.zh-CN.md)。

助手在开始运行时复核账号仍存在。每次运行保存单向归属摘要，首次消息在建立记忆线程前中断时也能按账号清理回放。运行仍活跃、回放或记忆清理失败时，系统保留待办。请在运行结束后、核验引用到期前检查。

## 删除与保留

| 删除（级联或显式） | 按设计保留 |
| --- | --- |
| `user`、`session`、`account` | `subscription`（Stripe 账本；webhook 为权威来源） |
| 该邮箱的 `verification` 行 | `iap_account` / `iap_subscription` 行——已解除账号关联的记录；保留 `claimed_at`（归属规则） |
| — | `iap_ownership_audit`、`iap_admin_action`、`runtime_settings_audit`、`app_client_config_audit`（明文的操作者 ID） |
| 该用户哈希对应的 `usage_buckets` 行 | |
| 用户的上传（`stored_object`）：`user_id` 置为 NULL，对象和行在下一次每小时清理时删除（[对象存储](./object-storage.zh-CN.md)） | |
| Mastra 线程、消息、状态和工作记忆（清理成功时） | |
| 登录状态下发送的 `app_feedback`；其 R2 截图在下一次每小时清理时删除 | 未登录状态下发送的 `app_feedback`——从未与账号关联（[App 反馈](./app-feedback-rating.zh-CN.md)） |
| PostHog person + 事件（已配置并核验时） | |

`registration_fact`、`report_entry` 的用户外键置空。Stripe 订阅、点包订单和点数流水、渠道引用及部分审计仍可含原始标识。接入方需要限制访问，并明确各类记录的保留期。

## 删除时的订阅处理

- **Stripe**　检查未安排停续的 `active`、`trialing`、`past_due`、`incomplete`、`unpaid`、`paused` 记录。仅对有可确认订阅编号的记录请求期末停续。未完成的 Checkout 留待后续签名事件核实，迟到事件须匹配原归属、客户与环境。如果 `unconfirmed` 大于零，明确提示用户联系支持，运营人员需核实续费状态。删号不自动退款。
- **Apple**　由用户在 App Store 订阅管理中停续。网页和确认邮件都提供提醒。

## 测试

- 单元测试：`packages/auth/src/account-deletion.test.ts`（verification 标识符集合、用量哈希固定向量、
  PostHog 请求结构）。
- 集成测试（仅限专用数据库）：
  `ACCOUNT_DELETION_TEST_DATABASE_URL=postgres://…127.0.0.1/northwind_account_deletion_test bun test packages/auth/src/account-deletion.postgres.test.ts`
- Web：`apps/web/src/lib/account.test.ts`（请求结构 + 错误映射）。

## 原生 iOS 集成

使用共享的 cookie jar 提交已登录用户的邮箱，或深链接到 `https://<web-origin>/account/delete`。Apple
授权码 token 的吊销仍是一个单独审核的流程（参见[原生 iOS 认证](./native-ios-auth.zh-CN.md)）。
