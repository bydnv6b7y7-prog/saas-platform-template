import { CopilotChatView } from "@copilotkit/react-core/v2";
import {
  createContext,
  useContext,
  type ComponentProps,
  type ComponentType,
  type RefObject,
} from "react";

type ScrollViewProps = ComponentProps<typeof CopilotChatView.ScrollView>;
type ScrollController = { scrollToBottom: (options: { animation: "instant" }) => unknown };

export const AssistantScrollController =
  createContext<RefObject<ScrollController | null> | null>(null);

// CopilotKit forwards these options to use-stick-to-bottom but does not expose
// them in the v2 ScrollView type yet.
const InstantScrollView = CopilotChatView.ScrollView as ComponentType<
  ScrollViewProps & {
    initial?: ScrollBehavior;
    resize?: ScrollBehavior;
    contextRef?: RefObject<ScrollController | null> | null;
  }
>;

export function AssistantScrollView(props: ScrollViewProps) {
  const controller = useContext(AssistantScrollController);
  return (
    <InstantScrollView
      {...props}
      initial="instant"
      resize="instant"
      contextRef={controller}
    />
  );
}
