import { expect, it, spyOn } from "bun:test";
import { EventType, type BaseEvent } from "@ag-ui/client";
import { MastraAgent } from "@ag-ui/mastra";
import { throwError } from "rxjs";

import { redactMastraRunErrors } from "./run-lifecycle";

for (const failure of ["provider event and error", "source error only"] as const) {
  it(`reports one safe failure from the cloned agent for ${failure}`, async () => {
    const providerError = new Error("private provider diagnostic");
    const localAgent = {
      getMemory: () => undefined,
      listTools: () => ({}),
      stream: () => { throw providerError; },
    };
    type Config = ConstructorParameters<typeof MastraAgent>[0];
    const agent = new MastraAgent({ agent: localAgent as unknown as Config["agent"] })
      .use(redactMastraRunErrors)
      .clone();
    if (failure === "source error only") {
      spyOn(agent, "run").mockReturnValue(throwError(() => providerError));
    }

    const events: BaseEvent[] = [];
    const errorLog = spyOn(console, "error").mockImplementation(() => {});
    try {
      await agent.runAgent({ runId: "run-1" }, {
        onEvent: ({ event }) => { events.push(event); },
      });
      expect(events.filter((event) => event.type === EventType.RUN_ERROR)).toEqual([{
        type: EventType.RUN_ERROR,
        message: "The assistant run did not complete.",
        code: "MASTRA_RUN_FAILED",
      }]);
      expect(events.at(-1)?.type).toBe(EventType.RUN_ERROR);
      expect(errorLog).toHaveBeenCalledTimes(1);
      expect(String(errorLog.mock.calls[0])).not.toContain(providerError.message);
    } finally {
      errorLog.mockRestore();
    }
  });
}
