// Dependency-free so release workflows (.github/workflows/deploy.yml) can read the
// production worker topology before running `bun install`.

export type ProductWorkerSpec = {
  name: string;
  command: string;
  env: string[];
  volume?: { name: string; mountPath: string };
};

export const productWorker: ProductWorkerSpec | null = null;
