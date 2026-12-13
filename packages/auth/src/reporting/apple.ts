import { appleProductMap, reportId as numericId } from "@northwind/env/admin-deployment";
import { gunzipSync } from "node:zlib";
import { and, desc, eq, lte } from "@northwind/db";
import { iapAccount, iapOwnershipAudit } from "@northwind/db/schema/iap";
import type { VerifiedTransaction } from "@northwind/better-auth-app-store/types";
import { currencyCode, reportDay, SALES_ZONE, salesInput } from "@northwind/env/admin-reporting";
import { importPKCS8, SignJWT } from "jose";
import { z } from "zod";

import { digest, majorAmount, publishBatch, savePayment, type Entry, type ReportDb } from "./ledger";

type AppleReportConfig = { vendor: string; appId: string; products: Record<string, string> };
export function appleReportConfig(vendor: string, appId: number, mapping: string, allowed: readonly string[]): AppleReportConfig {
  const products = appleProductMap(mapping, allowed);
  return { vendor: numericId.parse(vendor), appId: numericId.parse(String(appId)), products };
}

export async function downloadSubscriberReport(
  day: string, vendor: string, credentials: { issuer: string; keyId: string; privateKeyBase64: string },
  request: typeof fetch = fetch,
) {
  salesInput.parse({ from: day, to: day });
  const url = new URL("https://api.appstoreconnect.apple.com/v1/salesReports");
  for (const [key, value] of Object.entries({
    frequency: "DAILY", reportDate: day, reportType: "SUBSCRIBER", reportSubType: "DETAILED",
    version: "1_3", vendorNumber: numericId.parse(vendor),
  })) url.searchParams.set(`filter[${key}]`, value);
  const key = await importPKCS8(Buffer.from(credentials.privateKeyBase64, "base64").toString("utf8"), "ES256");
  const token = await new SignJWT({}).setProtectedHeader({ alg: "ES256", typ: "JWT", kid: credentials.keyId })
    .setIssuer(credentials.issuer).setIssuedAt().setExpirationTime("5m").setAudience("appstoreconnect-v1").sign(key);
  const result = await request(url, {
    headers: { authorization: `Bearer ${token}`, accept: "application/a-gzip" },
    signal: AbortSignal.timeout(30000), redirect: "error",
  });
  if (!result.ok) throw new Error(`App Store report unavailable (HTTP ${result.status})`);
  return new Uint8Array(await result.arrayBuffer());
}

function dateField(value: string) {
  const us = /^(\d{1,2})[\/-](\d{1,2})[\/-](\d{4})$/.exec(value);
  return z.iso.date().parse(us ? `${us[3]}-${us[1]!.padStart(2, "0")}-${us[2]!.padStart(2, "0")}` : value);
}

function parseSubscriberReport(day: string, file: Uint8Array, config: AppleReportConfig) {
  salesInput.parse({ from: day, to: day });
  const bytes = file[0] === 31 && file[1] === 139 ? gunzipSync(file, { maxOutputLength: 128 * 1024 * 1024 }) : file;
  const lines = new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/\r?\n+$/, "").split(/\r?\n/);
  const headers = lines.shift()!.split("\t");
  const required = ["Event Date", "App Apple ID", "Subscription Apple ID", "Customer Price", "Customer Currency", "Refund", "Units"];
  if (new Set(headers).size !== headers.length || required.some((field) => !headers.includes(field))) {
    throw new Error("Expected Subscriber Report 1_3, tab separated");
  }
  const scope = `${config.vendor}/${config.appId}`;
  const entries: Entry[] = [];
  let matched = 0;
  for (let i = 0; i < lines.length; i++) {
    const fields = lines[i]!.split("\t");
    if (fields.length !== headers.length) throw new Error(`Truncated report row ${i + 2}`);
    const value = (field: string) => fields[headers.indexOf(field)]?.trim() ?? "";
    if (numericId.parse(value("App Apple ID")) !== config.appId) continue;
    if (dateField(value("Event Date")) !== day) throw new Error("Report has a different sales day");
    const product = config.products[numericId.parse(value("Subscription Apple ID"))];
    if (!product) throw new Error(`Unmapped subscription on row ${i + 2}`);
    matched++;
    const price = value("Customer Price");
    const refund = value("Refund").toLowerCase();
    const units = value("Units");
    if (!/^-?\d{1,20}(?:\.\d{1,6})?$/.test(price) || !["", "yes", "no"].includes(refund)
      || !/^-?[01](?:\.0+)?$/.test(units)) throw new Error(`Ambiguous subscriber amount on row ${i + 2}`);
    if (/^-?0+(?:\.0+)?$/.test(price)) continue; // Free trials do not increase sales.
    const negative = price.startsWith("-");
    if ((negative || Number(units) !== 1) && refund !== "yes") throw new Error("Inconsistent refund marker");
    const kind = negative ? "refund" : refund === "yes" ? "reversal" : "sale";
    entries.push({
      scope, source: "apple", live: true, day, reference: `${day}/${i + 2}`,
      product, channel: "apple", currency: currencyCode.parse(value("Customer Currency")),
      original: kind !== "sale" && value("Purchase Date") ? dateField(value("Purchase Date")) : null,
      amount: price.replace(/^-/, ""), kind,
    });
  }
  // No file, an empty file, or a report for another app is never evidence of zero sales.
  if (!matched) throw new Error("No rows for the configured application");
  return {
    entries,
    batch: { source: "apple" as const, day, scope, format: "subscriber-1_3", rows: matched,
      digest: digest(Buffer.concat([Buffer.from(JSON.stringify(config.products)), Buffer.from(bytes)])) },
  };
}

export async function importSubscriberReport(database: ReportDb, day: string, file: Uint8Array, config: AppleReportConfig) {
  const { batch, entries } = parseSubscriberReport(day, file, config);
  return publishBatch(database, batch, entries);
}

export async function observeApplePayment(
  database: ReportDb, tx: VerifiedTransaction, origin: "sync" | "restore" | "notification",
) {
  if (tx.environment !== "Production" || !tx.purchaseAt || tx.purchaseAt > Date.now() || tx.priceMilli === 0) return;
  const occurredAt = new Date(tx.purchaseAt);
  const price = tx.priceMilli;
  const amount = price && price > 0 && tx.currency && currencyCode.safeParse(tx.currency).success ? majorAmount(price, 3) : null;
  let userId: string | null = null;
  if (tx.appAccountToken) {
    const [account] = await database.select({ userId: iapAccount.userId }).from(iapAccount).where(and(
      eq(iapAccount.bundleId, tx.bundleId), eq(iapAccount.appAccountToken, tx.appAccountToken), lte(iapAccount.createdAt, occurredAt),
    ));
    const [transfer] = await database.select({ to: iapOwnershipAudit.toUserId, at: iapOwnershipAudit.createdAt }).from(iapOwnershipAudit).where(and(
      eq(iapOwnershipAudit.bundleId, tx.bundleId), eq(iapOwnershipAudit.environment, tx.environment),
      eq(iapOwnershipAudit.originalTransactionId, tx.originalTransactionId),
    )).orderBy(desc(iapOwnershipAudit.createdAt)).limit(1);
    // A re-signed historical token after a transfer cannot establish its previous owner.
    if (account?.userId && (!transfer || (transfer.to === account.userId && transfer.at <= occurredAt))) {
      userId = account.userId;
    }
  }
  return savePayment(database, {
    source: "storekit", live: true, scope: tx.bundleId, reference: tx.transactionId, original: tx.originalTransactionId,
    userId, channel: "apple", product: tx.productId, day: reportDay(occurredAt, SALES_ZONE), occurredAt,
    kind: amount ? "sale" : "gap", amount, currency: amount ? tx.currency : null,
    reason: amount ? tx.purchaseReason : "missing_price",
  }, origin !== "restore" && !tx.revokedAt && !tx.isUpgraded,
  tx.purchaseReason === "RENEWAL" ? "renewal" : tx.purchaseReason === "PURCHASE" ? "initial" : "unknown");
}
