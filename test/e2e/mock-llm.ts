/**
 * A deterministic OpenAI-compatible chat model for end-to-end tests. By default every reply is
 * "E2E reply: <the last user message>". A rule whose `when` matches the last user
 * message can trigger a tool offered by the server. Rules can also require
 * a matching system message or a specific tool result from the previous step.
 */
export type MockModelRule = {
  when: RegExp;
  tool: string;
  arguments: Record<string, unknown>;
  systemIncludes?: string;
  afterTool?: { name: string; resultIncludes: readonly string[] };
};

type Message = { role: string; content?: unknown; name?: string; tool_call_id?: string };
type ChatRequest = {
  stream?: boolean;
  stream_options?: { include_usage?: boolean };
  messages?: (Message & { tool_calls?: { id: string; function: { name: string } }[] })[];
  tools?: { function: { name: string } }[];
};

const text = (content: unknown) => typeof content === "string"
  ? content
  : Array.isArray(content) ? content.map((part: { text?: string }) => part.text ?? "").join("") : "";

type MockReceipt = {
  model?: string;
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number; prompt_tokens_details?: { cached_tokens: number } } | null;
  holdOpen?: boolean;
  usageOnFinish?: boolean;
};

export function startMockLlm(port: number, rules: readonly MockModelRule[] = [], receiptForCall?: (call: number, options: { stream: boolean; includeUsage: boolean }) => MockReceipt) {
  let completions = 0;
  const toolCalls: { tool: string; arguments: Record<string, unknown> }[] = [];
  const server = Bun.serve({
    port,
    hostname: "127.0.0.1",
    async fetch(request) {
      const url = new URL(request.url);
      if (request.method === "GET" && url.pathname.endsWith("/models")) {
        return Response.json({ object: "list", data: [{ id: "e2e-model", object: "model", owned_by: "e2e" }] });
      }
      if (request.method !== "POST" || !url.pathname.endsWith("/chat/completions")) return new Response("not found", { status: 404 });
      completions++;
      const body = await request.json() as ChatRequest;
      const includeUsage = body.stream_options?.include_usage === true;
      const receipt = receiptForCall?.(completions, { stream: body.stream === true, includeUsage });
      const messages = body.messages ?? [];
      const last = messages.at(-1);
      const prompt = text([...messages].reverse().find((message) => message.role === "user")?.content).trim();
      const offered = new Set((body.tools ?? []).map((tool) => tool.function.name));

      let reply: { content: string } | { tool: string; arguments: Record<string, unknown> };
      const system = messages.filter((message) => message.role === "system" || message.role === "developer")
        .map((message) => text(message.content)).join("\n");
      const answeredTool = last?.role === "tool"
        ? messages.flatMap((message) => message.tool_calls ?? []).find((call) => call.id === last.tool_call_id)?.function.name ?? last.name
        : undefined;
      const rule = rules.find((candidate) => {
        if (!candidate.when.test(prompt) || !offered.has(candidate.tool)) return false;
        if (candidate.systemIncludes && !system.includes(candidate.systemIncludes)) return false;
        if (!candidate.afterTool) return last?.role !== "tool";
        return answeredTool === candidate.afterTool.name &&
          candidate.afterTool.resultIncludes.every((part) => text(last?.content).includes(part));
      });
      if (rule) {
        reply = { tool: rule.tool, arguments: rule.arguments };
      } else if (last?.role === "tool") {
        reply = { content: `E2E tool result: ${answeredTool ?? "unknown"}` };
      } else {
        reply = { content: `E2E reply: ${prompt.slice(0, 200)}` };
      }
      if ("tool" in reply) toolCalls.push(reply);

      const base = { id: `chatcmpl-${crypto.randomUUID()}`, created: Math.floor(Date.now() / 1000), model: receipt?.model ?? "e2e-model" };
      const usage = receipt?.usage === null ? undefined : (receipt?.usage ?? { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 });
      const call = "tool" in reply
        ? { id: `call_${crypto.randomUUID().slice(0, 8)}`, type: "function", function: { name: reply.tool, arguments: JSON.stringify(reply.arguments) } }
        : null;
      if (!body.stream) {
        const message = call ? { role: "assistant", content: null, tool_calls: [call] } : { role: "assistant", content: (reply as { content: string }).content };
        return Response.json({ ...base, object: "chat.completion", choices: [{ index: 0, message, finish_reason: call ? "tool_calls" : "stop" }], usage });
      }
      const chunk = (choices: unknown[], extra: object = {}) => `data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices, usage: includeUsage ? null : undefined, ...extra })}\n\n`;
      const parts: string[] = [chunk([{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }])];
      if (call) {
        // Name first, then the arguments in two pieces, as providers stream them.
        const half = Math.ceil(call.function.arguments.length / 2);
        parts.push(chunk([{ index: 0, delta: { tool_calls: [{ index: 0, id: call.id, type: "function", function: { name: call.function.name, arguments: "" } }] }, finish_reason: null }]));
        for (const piece of [call.function.arguments.slice(0, half), call.function.arguments.slice(half)]) {
          parts.push(chunk([{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: piece } }] }, finish_reason: null }]));
        }
      } else {
        for (const word of (reply as { content: string }).content.split(/(?<= )/)) parts.push(chunk([{ index: 0, delta: { content: word }, finish_reason: null }]));
      }
      if (!receipt?.holdOpen) {
        const finish = [{ index: 0, delta: {}, finish_reason: call ? "tool_calls" : "stop" }];
        // DeepSeek sends usage with the finish choice even when include_usage is omitted.
        parts.push(chunk(finish, receipt?.usageOnFinish ? { usage } : {}));
        if (includeUsage && !receipt?.usageOnFinish && usage !== undefined) parts.push(chunk([], { usage }));
        parts.push("data: [DONE]\n\n");
      }
      const encoder = new TextEncoder();
      const stream = new ReadableStream({
        start(controller) {
          for (const part of parts) controller.enqueue(encoder.encode(part));
          if (!receipt?.holdOpen) controller.close();
        },
      });
      return new Response(stream, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" } });
    },
  });
  return { url: server.url, stop: () => server.stop(true), completions: () => completions, toolCalls: () => [...toolCalls] };
}
