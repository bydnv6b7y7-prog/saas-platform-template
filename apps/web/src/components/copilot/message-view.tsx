import { AssistantReply, useToolReceiptDisplay } from "@/product/assistant";
import { CopilotChatMessageView } from "@copilotkit/react-core/v2";
import { LoaderCircle } from "lucide-react";
import type { ComponentProps } from "react";

import { ASSISTANT_RUN_PHASE_LABELS } from "@/lib/assistant-run-state";

import { useAssistantControl } from "./context";

export const AssistantMessageView = Object.assign(
  function AssistantMessageView({
    children: _children,
    ...props
  }: ComponentProps<typeof CopilotChatMessageView>) {
    const { activeTools, phase } = useAssistantControl();
    const displayReceipts = useToolReceiptDisplay(activeTools);
    return (
      <CopilotChatMessageView
        {...props}
        transformMessages={displayReceipts}
        assistantMessage={AssistantReply}
      >
        {({ messageElements, interruptElement }) => (
          <>
            {messageElements}
            {interruptElement}
            {phase ? (
              <div role="status" aria-live="polite" className="assistant-run-status">
                <LoaderCircle
                  className="assistant-spinner size-4 shrink-0"
                  aria-hidden="true"
                />
                <span>{ASSISTANT_RUN_PHASE_LABELS[phase]}</span>
              </div>
            ) : null}
          </>
        )}
      </CopilotChatMessageView>
    );
  },
  { Cursor: CopilotChatMessageView.Cursor },
);
