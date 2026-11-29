import {
  EventType,
  getRunOutcome,
  type BaseEvent,
  type MiddlewareFunction,
  type RunErrorEvent,
  type RunFinishedEvent,
} from "@ag-ui/client";
import { catchError, defer, map, of, takeWhile } from "rxjs";

import { logError } from "../logging";

export const FAILED_RUN_MESSAGE = "The assistant run did not complete.";

export function isCancelledRun(event: BaseEvent): boolean {
  return event.type === EventType.RUN_FINISHED &&
    getRunOutcome(event as RunFinishedEvent)?.type === "cancelled";
}

export function publicRunFailure(): RunErrorEvent {
  return {
    type: EventType.RUN_ERROR,
    message: FAILED_RUN_MESSAGE,
    code: "MASTRA_RUN_FAILED",
  };
}

function reportRunFailure(error?: unknown): RunErrorEvent {
  logError("mastra_ag_ui_run_failed", error);
  return publicRunFailure();
}

// Mastra copies registered middleware onto the agent CopilotKit clones per request.
export const redactMastraRunErrors: MiddlewareFunction = (input, next) =>
  defer(() => next.run(input)).pipe(
    map((event) => event.type === EventType.RUN_ERROR ? reportRunFailure() : event),
    catchError((error: unknown) => of(reportRunFailure(error))),
    // The adapter can send RUN_ERROR and then error the RxJS stream with provider details.
    takeWhile((event) => event.type !== EventType.RUN_ERROR, true),
  );
