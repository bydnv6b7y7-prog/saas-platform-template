# 文档

[English](README.md) | **简体中文**

| 文档 | 内容 |
| --- | --- |
| [部署](./deployment.zh-CN.md) | Dokploy + GitHub Actions：从空服务器到线上、备份、回滚 |
| [配置](./configuration.zh-CN.md) | 变量归属、可选集成、项目身份、Admin 运行设置 |
| [Admin 新装与验收](./admin-implementation.zh-CN.md) | 权限、Stripe 和 Apple 销售核对、增长与运营。附[设计目标](./admin-plan.zh-CN.md)和[实施前复审](./admin-review-20261212.zh-CN.md) |
| [平台边界](./platform-template.zh-CN.md) | 业务代码放在哪里、平台只经由哪些入口触达业务 |
| [邮箱验证](./email-verification.zh-CN.md) | 注册验证码、Cloudflare Email Sending |
| [订阅](./subscriptions.zh-CN.md) | Stripe Checkout / Portal 与权益 |
| [多模型 token 计费设计](./token-billing-design.zh-CN.md) | 文本点卡充值、扣点和退款，厂商用量归一及月结设计 |
| [App Store 内购](./app-store-subscriptions.zh-CN.md) | StoreKit 2：App 身份、凭据、服务器通知与验收 |
| [原生与 Web 登录](./native-ios-auth.zh-CN.md) | Google / GitHub / Apple、iOS 原生登录 |
| [原生 iOS API 与 OpenAPI](./native-ios-api.zh-CN.md) | `swift-openapi-generator`、OpenAPI 3.0.3 REST、AG-UI 流式对话、零 base64 附件 |
| [AI 助手](./ai-assistant.zh-CN.md) | Mastra + CopilotKit 运行骨架、额度、记忆 |
| [分析](./analytics.zh-CN.md) | PostHog、区域化同意、服务端转化事件 |
| [对象存储](./object-storage.zh-CN.md) | 上传用途、配额、浏览器直传 CORS、清理 |
| [反馈与评分](./app-feedback-rating.zh-CN.md) | iOS App 远程设置、反馈与 R2 截图 |
| [账号删除](./account-deletion.zh-CN.md) | 删除流程与保留记录 |

部分平台文档写于原产品时期，示例里可能提到原产品的页面；接口合同与约束适用于本模板。
