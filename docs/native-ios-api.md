# Native iOS API, OpenAPI & AI Streaming

**English** | [简体中文](native-ios-api.zh-CN.md)

> Status: Current · 2026-12-12
> Verified with Apple `swift-openapi-generator@1.14.4`, `swift-openapi-runtime@1.13.4`, `swift-openapi-urlsession@1.4.0`, and Swift 6.4.2 (`swift-tools-version: 6.0`).

This guide explains how a Swift iOS client connects to this backend using native `URLSession` (no Alamofire required), how `openapi/openapi.yaml` is generated and verified, and how to add new mobile REST endpoints without breaking the platform/product boundary.

## 1. Protocol map

Do not call `/trpc/*` from Swift. Each capability uses the protocol that fits its semantics best:

| Capability | Protocol | Endpoints / Reference |
| --- | --- | --- |
| Accounts & sessions | Better Auth Cookie REST | `/api/auth/*` ([Native and Web sign-in](./native-ios-auth.md)) |
| StoreKit 2 subscriptions | Better Auth App Store plugin | `/api/auth/app-store/*` ([App Store in-app purchases](./app-store-subscriptions.md)) |
| Remote config, feedback, billing status, assistant usage & threads, attachment uploads, product CRUD | **OpenAPI 3.0.3 REST** (`swift-openapi-generator`) | [`openapi/openapi.yaml`](../openapi/openapi.yaml) |
| AI chat streaming & reconnect | **AG-UI HTTP + SSE** (`URLSession.bytes(for:)`) | `POST /api/copilotkit/agent/assistant/{run,connect,stop/:runId}` |
| Attachment binary upload | **Direct-to-storage presigned `PUT`** (zero base64) | Presigned URL returned by `reserve*Upload` (R2 / S3) |

## 2. Swift OpenAPI client setup

### 2.1 Package & generator config

Copy [`openapi/openapi.yaml`](../openapi/openapi.yaml) into your Swift package target next to `openapi-generator-config.yaml`:

```yaml
generate:
  - types
  - client
accessModifier: public
```

In `Package.swift`, depend on Apple's official generator, runtime, and `URLSession` transport:

```swift
dependencies: [
    .package(url: "https://github.com/apple/swift-openapi-generator", from: "1.10.0"),
    .package(url: "https://github.com/apple/swift-openapi-runtime", from: "1.8.0"),
    .package(url: "https://github.com/apple/swift-openapi-urlsession", from: "1.1.0"),
]
```

### 2.2 Required `Client` configuration (3 invariants)

1. **Shared `URLSessionConfiguration.default`**: reuse the same `URLSession` (and `HTTPCookieStorage.shared`) used by Better Auth sign-in so `better-auth.session_token` / `__Secure-better-auth.session_token` cookies attach automatically.
2. **Fractional-second ISO-8601 dates**: JavaScript `Date.toISOString()` always emits `.000Z`, which `OpenAPIRuntime`'s default `.iso8601` date transcoder rejects with `DecodingError`. You **must** pass `.iso8601WithFractionalSeconds`.
3. **`Origin` header middleware on mutations**: cookie-authenticated `POST` / `PATCH` / `DELETE` routes enforce CSRF checks matching [Native and Web sign-in](./native-ios-auth.md) (`Origin` must match the configured API/auth origin, and `Sec-Fetch-Site` must not be `cross-site`).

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

> If an existing iOS app already uses Alamofire for legacy endpoints, keep Alamofire on `URLSessionConfiguration.default` and still run `URLSessionTransport` + `URLSession.bytes(for:)` directly on `URLSessionConfiguration.default`—system `HTTPCookieStorage.shared` shares the session automatically with zero adapter boilerplate.

### 2.3 Forward compatibility for remote config

`GET /api/app/config` (`getAppConfig`) intentionally types `review.triggers`, `feedback.categories`, and `feedback.contextualEntries` as open `String` arrays rather than closed Swift enums, so adding a new trigger or category on the server never breaks decoding on older App Store binaries. Ignore unrecognized strings client-side.

## 3. Zero-base64 chat attachments in Swift

Inline base64 payloads (`source.type == "data"` or `data:` URLs) are rejected at the server boundary (`400 inline_attachments_unsupported`) to prevent JSON bloat and API memory pressure.

1. **Discover capability**: call `client.getAssistantUsage()`. Inspect `usage.attachmentMimeTypes`:
   - If `nil` or empty (object storage unconfigured, model unconfigured, or monthly text-only credits active), hide the attachment button.
   - Otherwise filter the file/photo picker to `usage.attachmentMimeTypes` (e.g. PNG/JPEG/WebP on OpenAI-compatible/DeepSeek, plus PDF on OpenRouter).
2. **Reserve upload**: call `client.reserveAssistantAttachmentUpload(body: .json(.init(contentType: mimeType, byteLength: fileSize)))`.
3. **Stream binary directly to object storage (no cookies)**: use an **ephemeral** `URLSession` (`URLSession(configuration: .ephemeral)`) with `upload(for:fromFile:)` so large files never load into RAM and session cookies are never sent to R2:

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

4. **Confirm upload**: call `client.confirmAssistantAttachmentUpload(path: .init(id: ticket.id))` (verifies size and file magic bytes server-side).
5. **Reference in chat**: attach the stable URL `\(apiBaseURL)/api/assistant/attachments/\(confirmed.id)` inside the AG-UI user message's `image` or `document` content part (`source.type = "url"`).
6. **Preview & caching**: `GET /api/assistant/attachments/{id}` validates the session cookie and responds with `302 Found` pointing to a short-lived signed R2 URL (`Cache-Control: private, no-store`). **Cache downloaded images by attachment UUID (not the final signed R2 URL)**, and clear the private attachment cache on sign-out.

## 4. AI streaming (AG-UI SSE) over `URLSession.bytes(for:)`

Do not route AG-UI streaming through OpenAPI codegen or enable automatic retries on `POST .../run`.

- **Start a run**: `POST /api/copilotkit/agent/assistant/run` (`Accept: text/event-stream`, `Content-Type: application/json`, `Origin: <apiOrigin>`, plus `X-Prepaid-Account: <url-encoded userId>` when monthly credits are active).
- **Reconnect / load history**: `POST /api/copilotkit/agent/assistant/connect` replays durable events from PostgreSQL `mastra.ag_ui_events` and attaches to any active run after backgrounding or network loss.
- **Stop an active run**: `POST /api/copilotkit/agent/assistant/stop/{runId}`.

### Byte-level SSE parsing invariant

Never decode raw TCP chunks with `String(data: chunk, encoding: .utf8)` (multi-byte UTF-8 characters like CJK can split across TCP packets) and do not rely on `AsyncBytes.lines` when preserving empty-line SSE delimiters across OS versions. Accumulate raw bytes until `0x0A` (`\n`), strip a trailing `0x0D` (`\r`), and decode each complete line:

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

Reduce the yielded JSON frames strictly from real AG-UI events (`RUN_STARTED`, `TEXT_MESSAGE_START`, `TEXT_MESSAGE_CONTENT`, `TOOL_CALL_*`, `ACTIVITY_SNAPSHOT`, `RUN_FINISHED`, `RUN_ERROR`); never drive synthetic progress timers.

## 5. Adding new mobile REST endpoints on the server

1. **Keep domain rules in one place**: put shared validation, ownership, and DB transactions in `packages/product` (or `packages/api`), then call them from both tRPC (Web) and REST (iOS). See [`packages/product/src/routers/notes.ts`](../packages/product/src/routers/notes.ts) and [`apps/server/src/product/notes-routes.ts`](../apps/server/src/product/notes-routes.ts).
2. **Respect the platform/product seam**: put product REST routes inside `apps/server/src/product/` and mount them via `serverProduct.createRestApp()` in [`apps/server/src/product/index.ts`](../apps/server/src/product/index.ts). Never import `packages/product` directly from platform routes.
3. **Reuse platform helpers** from [`apps/server/src/openapi/common.ts`](../apps/server/src/openapi/common.ts) and [`apps/server/src/openapi/upload-routes.ts`](../apps/server/src/openapi/upload-routes.ts):
   - Give every route a unique camelCase `operationId` and explicit `tags`.
   - Name shared request/response schemas with `.openapi("MySchema")` (or `namedSchema("MySchema", schema)` for schemas imported from workspace packages).
   - Use `queryIntegerParam(...)` for integer query parameters and `isTrustedCookieMutation(...)` on every cookie-authenticated `POST`/`PATCH`/`DELETE`.
   - For file uploads, mount `createRestUploadApp(...)` rather than re-implementing storage reservation or magic-byte checks.
4. **Regenerate and verify drift**:

```bash
bun run openapi:export   # Regenerate openapi/openapi.yaml from live Hono routes
bun run openapi:check    # Fail if openapi/openapi.yaml is out of date
bun run check-types      # Includes check:boundaries and check:invariants
bun run test             # Includes openapi.test.ts (3.0.3 guard + byte-for-byte drift check)
```

`openapi/openapi.yaml` is exported offline by CLI and is intentionally **not** served on production HTTP routes.
