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
import { assistantFailureReassurance } from "@/product";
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
    console.error("[assistant] CopilotKit error", event.type);
    void queryClient.invalidateQueries({
      queryKey: assistantUsageQueryKey(userId),
    });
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
