import { ConnectedToolReceipts, useConnectedToolReceipts } from "@/product/assistant";
import {
  CopilotChatInput,
  CopilotChatMessageView,
  CopilotChatView,
  type CopilotChatInputProps,
  type CopilotChatViewProps,
} from "@copilotkit/react-core/v2";
import { LoaderCircle } from "lucide-react";
import { useEffect, useRef, useState, type ComponentProps } from "react";

import { AttachmentSidebarView } from "./attachment-composer";
import { focusChatInput, useAssistantControl } from "./context";
import { AssistantHeader } from "./header";
import { CopilotSurfaceBridge } from "./surface-bridge";

const THREAD_LOADING_DELAY_MS = 180;

const ThreadLoadingMessageView = Object.assign(
  function ThreadLoadingMessageView(
    _props: ComponentProps<typeof CopilotChatMessageView>,
  ) {
    const [visible, setVisible] = useState(false);

    useEffect(() => {
      const timer = window.setTimeout(
        () => setVisible(true),
        THREAD_LOADING_DELAY_MS,
      );
      return () => window.clearTimeout(timer);
    }, []);

    return (
      <div
        role={visible ? "status" : undefined}
        aria-live={visible ? "polite" : undefined}
        className="pointer-events-none absolute inset-x-0 top-1/2 z-10 flex -translate-y-1/2 justify-center px-6"
      >
        {visible ? (
          <span className="inline-flex items-center gap-2 text-sm text-muted-foreground">
            <LoaderCircle
              className="assistant-spinner size-4 shrink-0"
              aria-hidden="true"
            />
            Loading conversation…
          </span>
        ) : null}
      </div>
    );
  },
  { Cursor: CopilotChatMessageView.Cursor },
);

const ThreadLoadingInput = Object.assign(
  function ThreadLoadingInput(props: CopilotChatInputProps) {
    return (
      <CopilotChatInput
        {...props}
        onAddFile={undefined}
        onSubmitMessage={undefined}
        sendButton={{ disabled: true }}
        textArea={{
          disabled: true,
          placeholder: "Loading conversation…",
        }}
      />
    );
  },
  CopilotChatInput,
);

export const AssistantSidebarView = Object.assign(
  function AssistantSidebarView({
    input,
    isConnecting = false,
    messageView,
    ...props
  }: CopilotChatViewProps) {
    const { activeThreadId, historyOpen, open } = useAssistantControl();
    const receipts = useConnectedToolReceipts(activeThreadId);
    const loadingHistory = isConnecting && !receipts;
    const wasConnecting = useRef(isConnecting);

    useEffect(() => {
      const finishedConnecting = wasConnecting.current && !isConnecting;
      wasConnecting.current = isConnecting;
      if (finishedConnecting && open && !historyOpen) focusChatInput();
    }, [historyOpen, isConnecting, open]);

    return (
      <ConnectedToolReceipts.Provider value={receipts}>
        <AttachmentSidebarView
          {...props}
          aria-busy={isConnecting}
          defaultOpen={false}
          header={AssistantHeader}
          input={isConnecting ? ThreadLoadingInput : input}
          isConnecting={loadingHistory}
          messageView={loadingHistory ? ThreadLoadingMessageView : messageView}
          position="right"
          toggleButton={CopilotSurfaceBridge}
          width="var(--assistant-sidebar-width, 420px)"
        />
      </ConnectedToolReceipts.Provider>
    );
  },
  CopilotChatView,
);
