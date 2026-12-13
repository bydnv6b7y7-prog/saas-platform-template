import {
  ASSISTANT_OUTPUT_LIMIT_ACTIVITY,
  assistantContextErrors,
  type AssistantContextErrorCode,
} from "@northwind/product/assistant-contracts";
import type { ReactActivityMessageRenderer } from "@copilotkit/react-core/v2";
import { z } from "zod";

const noticeCode = z.enum(
  Object.keys(assistantContextErrors) as [
    AssistantContextErrorCode,
    ...AssistantContextErrorCode[],
  ],
);
const noticeSchema = z.object({
  runId: z.string(),
  code: noticeCode.optional(),
  cancelled: z.boolean().optional(),
  partial: z.boolean().optional(),
});
const projectedError = z.object({
  type: z.literal("RUN_ERROR"),
  code: noticeCode,
  metadata: z.object({ assistantRunId: z.string() }),
});

export function hasAssistantTerminalNotice(event: unknown): boolean {
  return projectedError.safeParse(event).success;
}

function OutputLimitNotice({ content }: { content: z.infer<typeof noticeSchema> }) {
  if (content.cancelled) {
    return (
      <p role="status" className="text-sm text-muted-foreground">
        {content.partial
          ? "Run cancelled. The response reached the output limit."
          : "Run cancelled."}
      </p>
    );
  }
  const failure = content.code ? assistantContextErrors[content.code] : undefined;
  return (
    <p role="status" className="text-sm text-muted-foreground">
      {failure
        ? failure.message
        : "The model reached its output limit. This response is partial."}
    </p>
  );
}

export const assistantActivityRenderers = [
  {
    activityType: ASSISTANT_OUTPUT_LIMIT_ACTIVITY,
    content: noticeSchema,
    render: OutputLimitNotice,
  },
] satisfies ReactActivityMessageRenderer<z.infer<typeof noticeSchema>>[];
