import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, test } from "bun:test";

import { buildOpenApiDocument, renderOpenApiYaml } from "./document";

const openapiPath = resolve(import.meta.dir, "../../../../openapi/openapi.yaml");

function walkSchemas(
  node: unknown,
  path: string,
  visit: (value: Record<string, unknown>, path: string) => void,
) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const [index, item] of node.entries()) {
      walkSchemas(item, `${path}[${index}]`, visit);
    }
    return;
  }
  const record = node as Record<string, unknown>;
  visit(record, path);
  for (const [key, value] of Object.entries(record)) {
    walkSchemas(value, `${path}.${key}`, visit);
  }
}

describe("OpenAPI 3.0.3 contract", () => {
  test("exports OpenAPI 3.0.3 with unique camelCase operationIds and zero 3.1-only schema traps", () => {
    const doc = buildOpenApiDocument();
    expect(doc.openapi).toBe("3.0.3");
    expect(doc.components?.securitySchemes).toHaveProperty("cookieAuth");

    const operationIds = new Set<string>();
    const paths = doc.paths ?? {};
    expect(Object.keys(paths).length).toBeGreaterThanOrEqual(15);

    for (const [routePath, methods] of Object.entries(paths)) {
      for (const [method, operation] of Object.entries(methods ?? {})) {
        if (!["get", "post", "put", "patch", "delete"].includes(method)) continue;
        const op = operation as { operationId?: string; tags?: string[] };
        expect(op.operationId, `${method.toUpperCase()} ${routePath} needs operationId`).toMatch(
          /^[a-z][A-Za-z0-9]+$/,
        );
        expect(operationIds.has(op.operationId!)).toBe(false);
        operationIds.add(op.operationId!);
        expect(op.tags?.length ?? 0).toBeGreaterThan(0);
      }
    }

    const forbidden: string[] = [];
    walkSchemas(doc, "root", (obj, path) => {
      if ("$schema" in obj) forbidden.push(`${path}: $schema`);
      if (Array.isArray(obj.type)) forbidden.push(`${path}: array type ${JSON.stringify(obj.type)}`);
      if (obj.type === "null") forbidden.push(`${path}: type=null`);
      if (Array.isArray(obj.enum) && obj.enum.includes(null)) {
        forbidden.push(`${path}: null inside enum`);
      }
    });
    expect(forbidden).toEqual([]);
  });

  test("keeps remote app config arrays open strings for older Swift client forward compatibility", () => {
    const doc = buildOpenApiDocument();
    const configSchema = doc.components?.schemas?.AppClientConfigResponse as {
      properties?: {
        review?: { properties?: { triggers?: { items?: { type?: string; enum?: unknown } } } };
        feedback?: {
          properties?: {
            categories?: { items?: { type?: string; enum?: unknown } };
            contextualEntries?: { items?: { type?: string; enum?: unknown } };
          };
        };
      };
    };

    expect(configSchema.properties?.review?.properties?.triggers?.items).toEqual({
      type: "string",
    });
    expect(configSchema.properties?.feedback?.properties?.categories?.items).toEqual({
      type: "string",
    });
    expect(configSchema.properties?.feedback?.properties?.contextualEntries?.items).toEqual({
      type: "string",
    });
  });

  test("uses a flat BillingCatalog schema without boolean-discriminated oneOf", () => {
    const doc = buildOpenApiDocument();
    const catalog = doc.components?.schemas?.BillingCatalog as Record<string, unknown>;
    expect(catalog.type).toBe("object");
    expect(catalog.oneOf).toBeUndefined();
    expect(catalog.anyOf).toBeUndefined();
  });

  test("committed openapi/openapi.yaml matches live route generation (no contract drift)", () => {
    const committed = readFileSync(openapiPath, "utf8");
    expect(committed).toBe(renderOpenApiYaml());
  });
});
