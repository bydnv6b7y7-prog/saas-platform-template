import { describe, expect, test } from "bun:test";
import { createServer, type AddressInfo } from "node:net";

import {
  allocateFreePort,
  buildE2EComposeConfig,
  canBindHost,
  parseExplicitPort,
  resolveServicePort,
} from "./e2e-runtime";

describe("e2e runtime helpers", () => {
  test("parses optional port overrides and rejects invalid values", () => {
    expect(parseExplicitPort(undefined, "S3_PORT")).toBeNull();
    expect(parseExplicitPort("", "S3_PORT")).toBeNull();
    expect(parseExplicitPort("   ", "S3_PORT")).toBeNull();
    expect(parseExplicitPort("1", "S3_PORT")).toBe(1);
    expect(parseExplicitPort(" 8025 ", "MAILPIT_PORT")).toBe(8025);
    expect(parseExplicitPort("65535", "POSTGRES_PORT")).toBe(65535);

    for (const invalid of ["0", "65536", "-1", "80.5", "abc"]) {
      expect(() => parseExplicitPort(invalid, "S3_PORT")).toThrow(/S3_PORT/);
    }
  });

  test("honors explicit port overrides and skips occupied or reserved ports", async () => {
    const used = new Set<number>([3200, 3201, 3202]);
    expect(await resolveServicePort("18333", "S3_PORT", used)).toBe(18333);
    expect(used.has(18333)).toBe(true);

    const occupiedServer = createServer();
    await new Promise<void>((resolve, reject) => {
      occupiedServer.once("error", reject);
      occupiedServer.listen({ port: 0, host: "0.0.0.0", exclusive: true }, () => resolve());
    });
    const occupiedPort = (occupiedServer.address() as AddressInfo).port;
    try {
      expect(await canBindHost(occupiedPort, "0.0.0.0")).toBe(false);
      const first = await resolveServicePort(undefined, "POSTGRES_PORT", used);
      const second = await allocateFreePort(used);
      expect(first).not.toBe(occupiedPort);
      expect(second).not.toBe(occupiedPort);
      expect(second).not.toBe(first);
      expect(used.has(first)).toBe(true);
      expect(used.has(second)).toBe(true);
    } finally {
      await new Promise<void>((resolve) => occupiedServer.close(() => resolve()));
    }
  });

  test("builds isolated Compose project config with optional external database", () => {
    const local = buildE2EComposeConfig(
      { PATH: "/usr/bin", DROP_ME: undefined },
      { postgres: 55100, mailpit: 58100, s3: 58333 },
      4242,
    );
    expect(local.project).toBe("northwind-e2e-4242");
    expect(local.services).toEqual(["postgres", "mailpit", "s3"]);
    expect(local.composeEnv).toEqual({
      PATH: "/usr/bin",
      POSTGRES_PORT: "55100",
      MAILPIT_PORT: "58100",
      S3_PORT: "58333",
      POSTGRES_CONTAINER_NAME: "northwind-e2e-4242-postgres",
    });

    const externalDb = buildE2EComposeConfig(
      {
        E2E_COMPOSE_PROJECT: "custom-e2e",
        E2E_DATABASE_ADMIN_URL: "postgresql://postgres:password@127.0.0.1:5432/postgres",
      },
      { postgres: 55101, mailpit: 58101, s3: 58334 },
      4242,
    );
    expect(externalDb.project).toBe("custom-e2e");
    expect(externalDb.services).toEqual(["mailpit", "s3"]);
    expect(externalDb.composeEnv.POSTGRES_CONTAINER_NAME).toBe("custom-e2e-postgres");
  });
});
