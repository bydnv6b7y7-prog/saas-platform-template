# 原生 iOS API、OpenAPI 与 AI 流式接入指南

[English](native-ios-api.md) | **简体中文**

> 状态：Current · 2026-12-12
> 实测验证工具链：Apple `swift-openapi-generator@1.14.4`、`swift-openapi-runtime@1.13.4`、`swift-openapi-urlsession@1.4.0` 与 Swift 6.4.2（`swift-tools-version: 6.0`）。

本文说明 Swift 原生 iOS 客户端如何基于原生 `URLSession`（无需 Alamofire）接入本后端、如何导出与校验 `openapi/openapi.yaml`，以及如何在不破坏平台/产品边界的前提下新增移动端 REST 接口。

## 1. 协议分工总览

**不要在 Swift 里直接调用 `/trpc/*`。** 每类能力按其语义使用最合适的协议：

| 能力 | 协议与客户端方案 | 端点 / 参考文档 |
| --- | --- | --- |
| 账号注册、登录、OTP、删号 | Better Auth Cookie REST | `/api/auth/*`（[原生与 Web 登录](./native-ios-auth.zh-CN.md)） |
| StoreKit 2 订阅同步 | Better Auth App Store 插件 | `/api/auth/app-store/*`（[App Store 内购](./app-store-subscriptions.zh-CN.md)） |
| 远端配置、反馈、计费状态、助手额度与会话、附件上传预约/确认、业务 CRUD | **OpenAPI 3.0.3 REST**（`swift-openapi-generator`） | [`openapi/openapi.yaml`](../openapi/openapi.yaml) |
| AI 流式对话与断线续传 | **AG-UI HTTP + SSE**（原生 `URLSession.bytes(for:)`） | `POST /api/copilotkit/agent/assistant/{run,connect,stop/:runId}` |
| 附件二进制上传 | **预签名 `PUT` 直传对象存储**（零 base64） | `reserve*Upload` 返回的 R2 / S3 预签名 URL |

## 2. Swift OpenAPI 客户端接入步骤

### 2.1 包依赖与生成器配置

将 [`openapi/openapi.yaml`](../openapi/openapi.yaml) 复制到 Swift Target 目录，并在同目录创建 `openapi-generator-config.yaml`：

```yaml
generate:
  - types
  - client
accessModifier: public
```

在 `Package.swift` 中引入 Apple 官方插件、运行时与 `URLSession` 传输层：

```swift
dependencies: [
    .package(url: "https://github.com/apple/swift-openapi-generator", from: "1.10.0"),
    .package(url: "https://github.com/apple/swift-openapi-runtime", from: "1.8.0"),
    .package(url: "https://github.com/apple/swift-openapi-urlsession", from: "1.1.0"),
]
```

### 2.2 初始化 `Client` 的 3 条必守不变量

1. **共享同一个 `URLSessionConfiguration.default`**：复用 Better Auth 登录所使用的 `URLSession`（共享系统 `HTTPCookieStorage.shared`），自动附带 `better-auth.session_token` / `__Secure-better-auth.session_token`。
2. **必须配置 `.iso8601WithFractionalSeconds`**：服务端所有时间戳来自 JavaScript `Date.toISOString()`，始终包含小数秒（`.000Z`）；`OpenAPIRuntime` 默认的 `.iso8601` 不解析小数秒，会在解码时抛出 `DecodingError`。
3. **写操作注入 `Origin` 头**：基于 Cookie 认证的 `POST` / `PATCH` / `DELETE` 路由强制执行 CSRF 校验（与 [原生与 Web 登录](./native-ios-auth.zh-CN.md) 一致：`Origin` 必须匹配已配置的 API/auth origin，且不得带 `Sec-Fetch-Site: cross-site`）。

```swift
import Foundation
import HTTPTypes
import OpenAPIRuntime
import OpenAPIURLSession

public struct OriginHeaderMiddleware: ClientMiddleware {
    public let origin: String

    public init(origin: String) {
        self.origin = origin
    }

    public func intercept(
        _ request: HTTPRequest,
        body: HTTPBody?,
        baseURL: URL,
        operationID: String,
        next: @Sendable (HTTPRequest, HTTPBody?, URL) async throws -> (HTTPResponse, HTTPBody?)
    ) async throws -> (HTTPResponse, HTTPBody?) {
        var request = request
        if request.method == .post || request.method == .patch || request.method == .delete {
            request.headerFields[.origin] = origin
        }
        return try await next(request, body, baseURL)
    }
}

public func makeAPIClient(apiBaseURL: URL, cookieSession: URLSession) -> Client {
    let origin = "\(apiBaseURL.scheme ?? "https")://\(apiBaseURL.host() ?? "")"
        + (apiBaseURL.port.map { ":\($0)" } ?? "")
    return Client(
        serverURL: apiBaseURL,
        configuration: .init(dateTranscoder: .iso8601WithFractionalSeconds),
        transport: URLSessionTransport(configuration: .init(session: cookieSession)),
        middlewares: [OriginHeaderMiddleware(origin: origin)]
    )
}
```

> 如果你的现有 iOS 项目已经在旧模块使用了 Alamofire，不需要硬写 Alamofire 适配器：只要两者都基于 `URLSessionConfiguration.default`，系统 `HTTPCookieStorage.shared` 会自动共享登录会话，OpenAPI 和 AI SSE 直接走原生 `URLSession` 即可。

### 2.3 远端配置的向前兼容

`GET /api/app/config`（`getAppConfig`）中的 `review.triggers`、`feedback.categories` 和 `feedback.contextualEntries` 在 OpenAPI 响应中刻意定义为开放 `String` 数组而非封闭 Swift `enum`，确保服务端以后新增触发时机或反馈分类时，旧版 App Store 二进制不会解码崩溃。客户端按约定忽略不认识的值即可。

## 3. 零 base64 聊天附件（iOS 端三步直传）

服务端运行边界明确拒绝任何内联 base64 附件（`source.type == "data"` 或 `data:` URI 会直接返回 `400 inline_attachments_unsupported`），避免大报文膨胀与 API 内存压力。

1. **探测可用能力**：调用 `client.getAssistantUsage()`，读取 `usage.attachmentMimeTypes`：
   - 若为 `nil` 或空数组（未配置 R2、未配置模型，或处于纯文本月度积分模式），直接隐藏附件入口。
   - 否则按 `usage.attachmentMimeTypes` 过滤照片/文件选择器（例如 OpenAI-compatible / DeepSeek 仅图片，OpenRouter 支持图片 + PDF）。
2. **预约预签名上传**：调用 `client.reserveAssistantAttachmentUpload(body: .json(.init(contentType: mimeType, byteLength: fileSize)))`。
3. **无 Cookie 流式直传对象存储**：使用**独立 `ephemeral` `URLSession`** 与 `upload(for:fromFile:)` 直接上传本地文件，既不把大文件读进内存，也不把站点 Cookie 泄露给 Cloudflare R2：

```swift
var putRequest = URLRequest(url: URL(string: ticket.url)!)
putRequest.httpMethod = "PUT"
putRequest.httpShouldHandleCookies = false
for (name, value) in ticket.headers.additionalProperties {
    putRequest.setValue(value, forHTTPHeaderField: name)
}
let (_, putResponse) = try await ephemeralSession.upload(for: putRequest, fromFile: localFileURL)
guard (putResponse as? HTTPURLResponse)?.statusCode == 200 else {
    throw UploadError.storagePutFailed
}
```

4. **服务端校验确认**：调用 `client.confirmAssistantAttachmentUpload(path: .init(id: ticket.id))`（服务端核验对象大小、MIME 与文件 Magic Bytes）。
5. **在聊天消息中引用**：把稳定路径 `\(apiBaseURL)/api/assistant/attachments/\(confirmed.id)` 填入 AG-UI 用户消息的 `image` / `document` 分片（`source.type = "url"`）。
6. **预览与本地缓存要点**：`GET /api/assistant/attachments/{id}` 验权后返回 `302 Found` 跳转到短时 R2 签名 URL（`Cache-Control: private, no-store`）。**务必以附件 UUID（而非每次变化的 R2 签名 URL）作为图片缓存 Key**，并在退出登录时清理私有附件缓存目录。

## 4. AI 流式对话（AG-UI SSE）

不要把 SSE 流式接口塞进 OpenAPI 代码生成，也**绝对不要对 `POST .../run` 开启自动重试**（重复提交会二次扣减配额或触发 `Thread already running`）。

- **发起对话**：`POST /api/copilotkit/agent/assistant/run`（请求头带 `Accept: text/event-stream`、`Content-Type: application/json`、`Origin: <apiOrigin>`；若启用月度积分，同时带 `X-Prepaid-Account: <URL 编码后的 userId>`）。
- **断线重连 / 加载历史**：`POST /api/copilotkit/agent/assistant/connect`（从 PostgreSQL `mastra.ag_ui_events` 重放事件，并无缝衔接后台切回时仍在运行中的流）。
- **停止生成**：`POST /api/copilotkit/agent/assistant/stop/{runId}`。

### 按字节切行的 SSE 解析规范

不要直接对每个 TCP 分片 `Data` 调用 `String(data: chunk, encoding: .utf8)`（中文等多字节 UTF-8 字符可能跨 TCP 包被截断），也不要依赖会跳过空行的 `AsyncBytes.lines`。推荐遍历 `URLSession.AsyncBytes` 按 `0x0A`（`\n`）切行后再解码 UTF-8：

```swift
func streamAGUIEvents(
    request: URLRequest,
    session: URLSession
) -> AsyncThrowingStream<Data, Error> {
    AsyncThrowingStream { continuation in
        let task = Task {
            do {
                let (bytes, response) = try await session.bytes(for: request)
                guard let http = response as? HTTPURLResponse, (200...299).contains(http.statusCode) else {
                    throw URLError(.badServerResponse)
                }
                var lineBuffer: [UInt8] = []
                var eventDataLines: [String] = []
                for try await byte in bytes {
                    if byte == 0x0A { // '\n'
                        if lineBuffer.last == 0x0D { lineBuffer.removeLast() }
                        let line = String(decoding: lineBuffer, as: UTF8.self)
                        lineBuffer.removeAll(keepingCapacity: true)
                        if line.isEmpty {
                            if !eventDataLines.isEmpty {
                                let payload = eventDataLines.joined(separator: "\n")
                                eventDataLines.removeAll(keepingCapacity: true)
                                if let data = payload.data(using: .utf8) {
                                    continuation.yield(data)
                                }
                            }
                        } else if line.hasPrefix("data:") {
                            let value = line.dropFirst(5)
                            eventDataLines.append(value.first == " " ? String(value.dropFirst()) : String(value))
                        }
                    } else {
                        lineBuffer.append(byte)
                    }
                }
                continuation.finish()
            } catch {
                continuation.finish(throwing: error)
            }
        }
        continuation.onTermination = { _ in task.cancel() }
    }
}
```

客户端 UI 状态应通过纯函数 Reducer 严格从真实 AG-UI 事件（`RUN_STARTED`、`TEXT_MESSAGE_START`、`TEXT_MESSAGE_CONTENT`、`TOOL_CALL_*`、`ACTIVITY_SNAPSHOT`、`RUN_FINISHED`、`RUN_ERROR`）推导，不要使用假进度定时器。

## 5. 服务端如何新增移动端 REST + OpenAPI 接口

1. **业务规则单一真源**：校验、归属权检查和数据库事务写在 `packages/product`（或 `packages/api`），同时供 Web 端 tRPC 和移动端 REST 复用。示例见 [`packages/product/src/routers/notes.ts`](../packages/product/src/routers/notes.ts) 与 [`apps/server/src/product/notes-routes.ts`](../apps/server/src/product/notes-routes.ts)。
2. **遵守平台/产品边界**：业务 REST 路由放在 `apps/server/src/product/`，通过 [`apps/server/src/product/index.ts`](../apps/server/src/product/index.ts) 的 `serverProduct.createRestApp()` 暴露给服务端外壳和 OpenAPI 导出器。平台代码不得直接 import 产品内部模块。
3. **复用平台 OpenAPI 工具**：使用 [`apps/server/src/openapi/common.ts`](../apps/server/src/openapi/common.ts) 与 [`apps/server/src/openapi/upload-routes.ts`](../apps/server/src/openapi/upload-routes.ts)：
   - 每个路由显式声明唯一的 camelCase `operationId` 与 `tags`。
   - 复用 Schema 时用 `.openapi("SchemaName")`（从其他 workspace 包导入的 Zod v4 Schema 用 `namedSchema("SchemaName", schema)`）。
   - 整数 query 参数统一用 `queryIntegerParam(...)`，所有 Cookie 认证的写操作必须调用 `isTrustedCookieMutation(...)`。
   - 文件上传直接复用 `createRestUploadApp(...)`，不要手写重复的配额与 Magic Bytes 校验。
4. **导出契约并过门禁**：

```bash
bun run openapi:export   # 从真实 Hono OpenAPI 路由重新导出 openapi/openapi.yaml
bun run openapi:check    # 校验已提交的 openapi/openapi.yaml 与代码无漂移
bun run check-types      # 包含 check:boundaries 与 check:invariants
bun run test             # 包含 openapi.test.ts（3.0.3 合规校验 + 逐字节漂移检查）
```

`openapi/openapi.yaml` 仅通过离线 CLI 生成，**不在生产环境 HTTP 路径公开暴露**。
