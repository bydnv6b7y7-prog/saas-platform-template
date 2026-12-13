import {
  CopilotChatInput,
  CopilotSidebarView,
  useCopilotChatConfiguration,
  type CopilotChatInputProps,
  type CopilotChatViewProps,
} from "@copilotkit/react-core/v2";
import { Paperclip } from "lucide-react";
import { createContext, useContext, useLayoutEffect, useRef, type ComponentProps } from "react";

import { AssistantScrollController } from "./scroll-view";

// CopilotKit owns the queue in the view. Its input slot receives only the text draft.
const AttachmentQueue = createContext<CopilotChatViewProps["attachments"]>(undefined);

export function AttachmentSidebarView(props: ComponentProps<typeof CopilotSidebarView>) {
  const scrollController = useRef(null);
  const threadId = useCopilotChatConfiguration()?.threadId;
  const previousThread = useRef(threadId);
  useLayoutEffect(() => {
    if (threadId === previousThread.current) return;
    previousThread.current = threadId;
    for (const file of props.attachments ?? []) props.onRemoveAttachment?.(file.id);
  }, [threadId, props.attachments, props.onRemoveAttachment]);

  return (
    <AttachmentQueue.Provider value={props.attachments}>
      <AssistantScrollController.Provider value={scrollController}>
        <CopilotSidebarView {...props} />
      </AssistantScrollController.Provider>
    </AttachmentQueue.Provider>
  );
}

function AttachFileButton({
  onAddFile,
  toolsMenu,
  ...props
}: ComponentProps<typeof CopilotChatInput.AddMenuButton>) {
  if (toolsMenu?.length) {
    return (
      <CopilotChatInput.AddMenuButton
        {...props}
        toolsMenu={toolsMenu}
        onAddFile={onAddFile}
      />
    );
  }
  return (
    <CopilotChatInput.ToolbarButton
      {...props}
      labelKey="chatInputToolbarAddButtonLabel"
      icon={<Paperclip className="size-5" />}
      disabled={props.disabled || !onAddFile}
      onClick={onAddFile}
    />
  );
}

export function AttachmentChatInput(props: CopilotChatInputProps) {
  const attachments = useContext(AttachmentQueue);
  const scrollController = useContext(AssistantScrollController);
  const sending = useRef<string | undefined>(undefined);
  const uploading = attachments?.some((file) => file.status === "uploading");
  const onSubmit = props.onSubmitMessage;
  const submit =
    onSubmit && !uploading
      ? (text: string) => {
          // Sending a new message resumes the SDK's bottom pin after keyboard panning.
          // Subsequent scrolling remains under the user's control.
          if (document.querySelector("[data-assistant-visual-viewport]")) {
            scrollController?.current?.scrollToBottom({ animation: "instant" });
          }
          return onSubmit(text);
        }
      : undefined;
  const addMenuButton = props.addMenuButton ?? AttachFileButton;
  const readyId = attachments?.find((file) => file.status === "ready")?.id;
  if (!submit || !readyId || props.value?.trim() || props.isRunning || props.mode === "transcribe") {
    return (
      <CopilotChatInput
        {...props}
        addMenuButton={addMenuButton}
        onSubmitMessage={submit}
      />
    );
  }

  // The SDK's submit handler consumes ready attachments even when the draft is empty.
  // Guard repeated Enter/click events while it asynchronously drains the same queue.
  const send = () => {
    if (sending.current === readyId) return;
    sending.current = readyId;
    const release = () => {
      if (sending.current === readyId) sending.current = undefined;
    };
    void Promise.resolve(submit("")).then(release, release);
  };

  return (
    <CopilotChatInput
      {...props}
      addMenuButton={addMenuButton}
      sendButton={{ disabled: false, onClick: send }}
      onKeyDownCapture={(event) => {
        if (
          event.target instanceof HTMLTextAreaElement &&
          event.key === "Enter" &&
          !event.shiftKey &&
          !event.nativeEvent.isComposing &&
          event.keyCode !== 229
        ) {
          event.preventDefault();
          event.stopPropagation();
          if (!event.repeat) send();
        }
      }}
    />
  );
}
