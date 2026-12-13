import type { AssistantUsageStatus } from "@northwind/billing";
import { CopilotKit } from "@copilotkit/react-core/v2";
import "@copilotkit/react-core/v2/styles.css";
import { useQueryClient } from "@tanstack/react-query";
import {
  useCallback,
  useMemo,
  useState,
} from "react";

import {
  COPILOT_RUNTIME_URL,
  type CopilotErrorEvent,
} from "./context";
import { AssistantRuntime } from "./runtime";
import { assistantUsageQueryKey } from "@/lib/assistant-usage";
import { prepaidWalletQueryKey } from "@/lib/billing";
import { assistantFailureReassurance } from "@/product";
import { assistantActivityRenderers, hasAssistantTerminalNotice } from "@/product/assistant";
import { assistantName } from "@/lib/brand";

export function AssistantCopilot({
  open,
  onOpenChange,
  usage,
  userId,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  usage: AssistantUsageStatus;
  userId: string;
}) {
  const queryClient = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const handleError = useCallback((event: CopilotErrorEvent) => {
    void Promise.all([
      queryClient.invalidateQueries({ queryKey: assistantUsageQueryKey(userId) }),
      queryClient.invalidateQueries({ queryKey: prepaidWalletQueryKey(userId) }),
    ]);
    if ("event" in event.context && hasAssistantTerminalNotice(event.context.event)) return;
    console.error("[assistant] CopilotKit error", event.type);
    setError(
      usage.monthlyAllowance
        ? `${assistantName} could not complete this request. You can check completed model calls in Billing.`
        : `${assistantName} could not complete this request. ${assistantFailureReassurance}`,
    );
  }, [queryClient, userId, usage.monthlyAllowance]);
  const clearError = useCallback(() => setError(null), []);
  const headers = useMemo(() => ({ "X-Prepaid-Account": encodeURIComponent(userId) }), [userId]);

  return (
    <CopilotKit
      renderActivityMessages={assistantActivityRenderers}
      runtimeUrl={COPILOT_RUNTIME_URL}
      credentials="include"
      headers={headers}
      useSingleEndpoint={false}
      enableInspector={false}
      showDevConsole={false}
      onError={handleError}
    >
      <AssistantRuntime
        clearError={clearError}
        open={open}
        error={error}
        onOpenChange={onOpenChange}
        usage={usage}
        userId={userId}
      />
    </CopilotKit>
  );
}
