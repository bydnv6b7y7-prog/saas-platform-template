# Docs

**English** | [简体中文](README.zh-CN.md)

| Doc | Contents |
| --- | --- |
| [Deployment](./deployment.md) | Dokploy + GitHub Actions: from an empty server to production, backups, rollback |
| [Configuration](./configuration.md) | Variable ownership, optional integrations, project identity, Admin runtime settings |
| [Admin setup](./admin-implementation.zh-CN.md) (Chinese) | Access, Stripe and Apple sales, product analytics and operations. See the [design](./admin-plan.zh-CN.md) and [pre-implementation review](./admin-review-20261212.zh-CN.md). |
| [Platform boundary](./platform-template.md) | Where product code goes, and the only entries through which the platform reaches it |
| [Email verification](./email-verification.md) | Sign-up verification codes, Cloudflare Email Sending |
| [Subscriptions](./subscriptions.md) | Stripe Checkout / Portal and entitlements |
| [App Store in-app purchases](./app-store-subscriptions.md) | StoreKit 2: App identity, credentials, server notifications and acceptance |
| [Native and Web sign-in](./native-ios-auth.md) | Google / GitHub / Apple, native iOS sign-in |
| [Native iOS API & OpenAPI](./native-ios-api.md) | `swift-openapi-generator`, OpenAPI 3.0.3 REST, AG-UI SSE streaming, zero-base64 attachments |
| [AI assistant](./ai-assistant.md) | Mastra + CopilotKit runtime skeleton, quotas, memory |
| [Analytics](./analytics.md) | PostHog, region-aware consent, server-side conversion events |
| [Object storage](./object-storage.md) | Upload purposes, quotas, browser-direct CORS, cleanup |
| [Feedback and rating](./app-feedback-rating.md) | iOS App remote settings, feedback and R2 screenshots |
| [Account deletion](./account-deletion.md) | Deletion flow and retained records |

Some platform docs were written during the original product's era, and their examples may mention the original product's pages; the interface contracts and constraints apply to this template.
