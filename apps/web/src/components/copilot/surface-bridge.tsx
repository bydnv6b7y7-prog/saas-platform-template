import type { CopilotChatToggleButtonProps } from "@copilotkit/react-core/v2";
import { forwardRef } from "react";

import { assistantName } from "@/lib/brand";

import { useAssistantControl } from "./context";
import { useAssistantSurface } from "./use-assistant-surface";

export const CopilotSurfaceBridge = forwardRef<
  HTMLButtonElement,
  CopilotChatToggleButtonProps
>(function CopilotSurfaceBridge() {
  const { historyOpen, onOpenChange, open, setHistoryOpen } =
    useAssistantControl();
  useAssistantSurface({
    open,
    onOpenChange,
    historyOpen,
    setHistoryOpen,
    label: `${assistantName} assistant`,
  });
  return null;
});
