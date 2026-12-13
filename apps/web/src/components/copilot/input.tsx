import {
  CopilotChatInput,
  type CopilotChatInputProps,
} from "@copilotkit/react-core/v2";

import { AttachmentChatInput } from "./attachment-composer";
import { useAssistantControl } from "./context";
import { assistantInputLimit } from "@/lib/assistant-usage";

export const AssistantInput = Object.assign(
  function AssistantInput(props: CopilotChatInputProps) {
    const { usage } = useAssistantControl();
    const exhausted = assistantInputLimit(usage);
    const blocked = Boolean(exhausted) && !props.isRunning;

    return (
      <AttachmentChatInput
        {...props}
        onAddFile={blocked ? undefined : props.onAddFile}
        onSubmitMessage={blocked ? undefined : props.onSubmitMessage}
        sendButton={blocked ? { disabled: true } : props.sendButton}
        textArea={
          exhausted
            ? {
                disabled: true,
                placeholder: exhausted,
              }
            : props.textArea
        }
      />
    );
  },
  {
    SendButton: CopilotChatInput.SendButton,
    ToolbarButton: CopilotChatInput.ToolbarButton,
    StartTranscribeButton: CopilotChatInput.StartTranscribeButton,
    CancelTranscribeButton: CopilotChatInput.CancelTranscribeButton,
    FinishTranscribeButton: CopilotChatInput.FinishTranscribeButton,
    AddMenuButton: CopilotChatInput.AddMenuButton,
    TextArea: CopilotChatInput.TextArea,
    AudioRecorder: CopilotChatInput.AudioRecorder,
    Disclaimer: CopilotChatInput.Disclaimer,
  },
);
