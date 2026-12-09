import { assistantFinishedOutcome } from "@northwind/product/assistant-contracts";
import { useCopilotKit } from "@copilotkit/react-core/v2";
import { createContext, useEffect, useState } from "react";

export type ConnectedToolStatus =
  | "waiting"
  | "unconfirmed"
  | "unverified"
  | "cancelled"
  | "paused"
  | "missing"
  | "syncing";

export const ConnectedToolReceipts = createContext<
  ReadonlyMap<string, ConnectedToolStatus> | undefined
>(undefined);

/**
 * Observe tool outcomes for display. A connect request has its own input.runId, while
 * replayed events retain the original run's ID and never own local execution.
 */
export function useConnectedToolReceipts(threadId: string) {
  const { copilotkit } = useCopilotKit();
  const [view, setView] = useState<{
    thread: string;
    calls: ReadonlyMap<string, ConnectedToolStatus>;
  }>();

  useEffect(() => {
    const calls = new Map<string, ConnectedToolStatus>();
    const publish = () => setView({ thread: threadId, calls: new Map(calls) });
    setView(undefined);
    let detach: (() => void) | undefined;
    const subscription = copilotkit.subscribe({
      onAgentRunStarted: ({ agent }) => {
        if (agent.threadId !== threadId) return;
        detach?.();
        let watching = true;
        let originalRun: string | undefined;
        const pending = new Set<string>();
        let localRun = false;
        const snapshotOnly = new Set<string>();

        const settle = (status: ConnectedToolStatus, ids = pending) => {
          if (!watching || !ids.size) return;
          for (const id of ids) calls.set(id, status);
          ids.clear();
          publish();
        };

        const endRun = (status: ConnectedToolStatus) => {
          if (!watching) return;
          settle(status);
          // MESSAGES_SNAPSHOT covers the thread, not one run. A terminal tells us to stop
          // showing progress, but cannot attribute these unowned calls to the run that ended.
          let changed = false;
          for (const id of snapshotOnly) {
            if (calls.get(id) !== "syncing") continue;
            snapshotOnly.delete(id);
            calls.set(id, "unverified");
            changed = true;
          }
          if (changed) publish();
          originalRun = undefined;
        };

        const observer = agent.subscribe({
          onRunStartedEvent: ({ event, input }) => {
            if (!watching) return;
            settle("unconfirmed");
            localRun = event.runId === input.runId;
            originalRun = event.runId;
          },
          onMessagesSnapshotEvent: ({ event }) => {
            if (!watching) return;
            const resolved = new Set(
              event.messages.flatMap((m) => (m.role === "tool" ? [m.toolCallId] : [])),
            );
            const listed = new Set(
              event.messages.flatMap((m) =>
                m.role === "assistant" ? (m.toolCalls?.map((call) => call.id) ?? []) : [],
              ),
            );
            let changed = false;
            // A snapshot replaces the message list. A persisted result can be delivered without
            // another result event; dropping it from all pending sets also prevents re-adding it at EOF.
            for (const id of resolved) pending.delete(id);
            for (const id of calls.keys()) {
              if (!resolved.has(id) && (listed.has(id) || pending.has(id))) continue;
              pending.delete(id);
              snapshotOnly.delete(id);
              calls.delete(id);
              changed = true;
            }
            if (!localRun) {
              for (const id of listed) {
                const prior = calls.get(id);
                if (
                  resolved.has(id) ||
                  (prior !== undefined && prior !== "unconfirmed" && prior !== "unverified")
                ) {
                  continue;
                }
                snapshotOnly.add(id);
                calls.set(id, "syncing");
                changed = true;
              }
            }
            if (changed) publish();
          },
          onToolCallStartEvent: ({ event }) => {
            if (!watching || !originalRun) return;
            snapshotOnly.delete(event.toolCallId);
            pending.add(event.toolCallId);
            // The submitting tab renders its live tool card until the wire closes.
            if (localRun) return;
            calls.set(event.toolCallId, "waiting");
            publish();
          },
          onToolCallResultEvent: ({ event }) => {
            if (!watching) return;
            pending.delete(event.toolCallId);
            snapshotOnly.delete(event.toolCallId);
            if (calls.delete(event.toolCallId)) publish();
          },
          onRunFinishedEvent: ({ event, outcome }) => {
            if (event.runId !== originalRun) return;
            // A successful run may leave frontend tools for the submitting tab to execute.
            // A cancellation or interrupt settles the run for both author and observer.
            const status = assistantFinishedOutcome(event, outcome);
            if (localRun && status === "success") pending.clear();
            endRun(
              status === "cancelled"
                ? "cancelled"
                : status === "interrupt"
                  ? "paused"
                  : "missing",
            );
          },
          onRunErrorEvent: () => {
            // RUN_ERROR has no runId in AG-UI. Only pending calls from this wire's active
            // RUN_STARTED are known to belong to the failed run.
            endRun("missing");
          },
          onRunFailed: () => {
            settle("unconfirmed");
            settle("unconfirmed", snapshotOnly);
          },
          onRunFinalized: () => {
            // A clean history load with no run events is an idle legacy snapshot. An observed
            // run without a terminal event has an unknown outcome even if the socket closed cleanly.
            settle("unconfirmed");
            settle("missing", snapshotOnly);
            originalRun = undefined;
          },
        });
        detach = () => {
          settle("unconfirmed");
          settle("unconfirmed", snapshotOnly);
          watching = false;
          observer.unsubscribe();
        };
      },
    });
    return () => {
      subscription.unsubscribe();
      detach?.();
    };
  }, [copilotkit, threadId]);

  return view?.thread === threadId ? view.calls : undefined;
}
