import { protectedProcedure, publicProcedure, router } from "@northwind/api";
import { createAdminReportsRouter, platformConfigRouters, platformRouters } from "@northwind/api/routers/index";
import { createFeatureFlagsRouter } from "@northwind/api/routers/feature-flags";
import { createUploadRouter } from "@northwind/api/routers/uploads";
import { z } from "zod";

import { assistantAttachments } from "./assistant-contracts";
import { NOTE_ACTION, NOTE_CREATION_GATE } from "./notes";
import { notesRouter } from "./routers/notes";

/** Example product procedures; replace with your own routers. */
const exampleRouter = router({
  hello: publicProcedure
    .input(z.object({ name: z.string().trim().min(1).max(80).optional() }))
    .query(({ input }) => ({ message: `Hello, ${input.name ?? "world"}!` })),
  whoami: protectedProcedure.query(({ ctx }) => ({ id: ctx.session.user.id, email: ctx.session.user.email })),
});

/** Composition root: platform procedures plus this product's procedures. */
export const appRouter = router({
  ...platformRouters,
  adminReports: createAdminReportsRouter(NOTE_ACTION),
  featureFlags: createFeatureFlagsRouter(undefined, undefined, [NOTE_CREATION_GATE]),
  config: router({ ...platformConfigRouters }),
  assistantAttachments: createUploadRouter(assistantAttachments),
  example: exampleRouter,
  notes: notesRouter,
});
export type AppRouter = typeof appRouter;
