import { createServer, type AddressInfo } from "node:net";

/** Parses an optional environment port override, rejecting invalid port numbers. */
export function parseExplicitPort(value: string | undefined, name: string): number | null {
  if (value === undefined) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (!/^[1-9]\d{0,4}$/.test(trimmed)) {
    throw new Error(`${name} must be an integer TCP port between 1 and 65535; got ${JSON.stringify(value)}`);
  }
  const port = Number(trimmed);
  if (port < 1 || port > 65535) {
    throw new Error(`${name} must be an integer TCP port between 1 and 65535; got ${JSON.stringify(value)}`);
  }
  return port;
}

/** Checks whether `port` can be bound on `host` (treats unavailable IPv6 stacks as non-blocking). */
export function canBindHost(port: number, host: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "EADDRINUSE" || error.code === "EACCES") {
        resolve(false);
        return;
      }
      if (error.code === "EADDRNOTAVAIL" || error.code === "EAFNOSUPPORT") {
        resolve(true);
        return;
      }
      reject(error);
    });
    server.once("listening", () => {
      server.close(() => resolve(true));
    });
    server.listen({ port, host, exclusive: true });
  });
}

function bindEphemeralPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.once("listening", () => {
      const address = server.address() as AddressInfo | null;
      server.close((closeError) => {
        if (closeError) {
          reject(closeError);
          return;
        }
        if (!address || typeof address === "string") {
          reject(new Error("Could not read ephemeral port"));
          return;
        }
        resolve(address.port);
      });
    });
    server.listen({ port: 0, host: "0.0.0.0", exclusive: true });
  });
}

/** Allocates a free local TCP port not already reserved in `used`. */
export async function allocateFreePort(used: Set<number>): Promise<number> {
  for (let attempt = 0; attempt < 32; attempt++) {
    const port = await bindEphemeralPort();
    if (used.has(port)) continue;
    if (!(await canBindHost(port, "::"))) continue;
    used.add(port);
    return port;
  }
  throw new Error("Could not allocate a free local TCP port after 32 attempts");
}

/** Resolves an explicit port override or allocates a free ephemeral port for an E2E service. */
export async function resolveServicePort(
  explicit: string | undefined,
  name: string,
  used: Set<number>,
): Promise<number> {
  const parsed = parseExplicitPort(explicit, name);
  if (parsed !== null) {
    used.add(parsed);
    return parsed;
  }
  return allocateFreePort(used);
}

/** Builds an isolated Docker Compose project name, service list, and environment for E2E runs. */
export function buildE2EComposeConfig(
  env: Record<string, string | undefined>,
  ports: { postgres: number; mailpit: number; s3: number },
  pid = process.pid,
): { project: string; services: string[]; composeEnv: Record<string, string> } {
  const project = env.E2E_COMPOSE_PROJECT?.trim() || `northwind-e2e-${pid}`;
  const services = env.E2E_DATABASE_ADMIN_URL?.trim()
    ? ["mailpit", "s3"]
    : ["postgres", "mailpit", "s3"];
  const baseEnv = Object.fromEntries(
    Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
  return {
    project,
    services,
    composeEnv: {
      ...baseEnv,
      POSTGRES_PORT: String(ports.postgres),
      MAILPIT_PORT: String(ports.mailpit),
      S3_PORT: String(ports.s3),
      POSTGRES_CONTAINER_NAME: `${project}-postgres`,
    },
  };
}
