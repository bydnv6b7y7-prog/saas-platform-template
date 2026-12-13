import { NOTE_ACTION } from "@northwind/product/notes";

/** This product's analytics events, merged into the platform contract (@northwind/analytics). */
declare module "@northwind/analytics" {
  interface ProductAnalyticsEvents {
    note_created: { source: "page" | "assistant"; has_attachment: boolean };
  }
}

/** Runtime allowlist for optional product-specific event attributes. */
export function productEventProperties(event: string, properties: Record<string, unknown>) {
  if (event === NOTE_ACTION.event && (properties.source === "page" || properties.source === "assistant") &&
      typeof properties.has_attachment === "boolean") {
    return { definition_version: NOTE_ACTION.version, source: properties.source, has_attachment: properties.has_attachment };
  }
  return null;
}
