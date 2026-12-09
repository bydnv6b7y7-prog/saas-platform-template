import { productWorker, type ProductWorkerSpec } from "./deployment-worker";

export { productWorker, type ProductWorkerSpec };

type Values = Record<string, string | undefined>;

export type ProductDeploymentContext = {
  /** Resolved Dokploy internal Docker hostname (`application.one().appName`) for the worker service. */
  workerAppName?: string;
};

/**
 * Product additions to the Dokploy topology (scripts/dokploy-provision.ts). The platform provisions
 * PostgreSQL, the migration job, the API and the web app; a product adds variables and at most one
 * background worker here.
 */
export type ProductDeployment = {
  /** Variables for every server-image process (migration, API, worker). */
  serverEnv(production: Values, local: Values): string[];
  /** Variables only the API process receives, e.g. external product credentials and worker URL. */
  apiEnv(production: Values, local: Values, context?: ProductDeploymentContext): string[];
  /** Variables only the worker process receives (e.g. private bucket credentials). */
  workerEnv?(production: Values, local: Values): string[];
  /** Long-running worker on the server image (Dokploy app `<project>-<name>`) with an optional volume, or null. */
  worker: ProductWorkerSpec | null;
};

export const productDeployment: ProductDeployment = {
  serverEnv: () => [],
  apiEnv: () => [],
  worker: productWorker,
};
