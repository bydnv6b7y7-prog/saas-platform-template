import { formatPrepaidPoints, prepaidStatusSchema, type PrepaidQuote } from "@northwind/billing/prepaid";
import { Button } from "@northwind/ui/components/button";
import { Card } from "@northwind/ui/components/card";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { z } from "zod";
import { getApiBaseURL } from "@/lib/api-url";
import { prepaidWalletQueryKey } from "@/lib/billing";

async function walletRequest(userId: string, path: string, body?: object) {
  const response = await fetch(getApiBaseURL() + "/api/billing/prepaid/" + path, {
    method: body ? "POST" : "GET",
    credentials: "include",
    headers: {
      "X-Prepaid-Account": encodeURIComponent(userId),
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const data: unknown = await response.json();
  if (!response.ok) {
    const code = z.object({ error: z.string() }).safeParse(data);
    throw new Error(code.success ? code.data.error.replaceAll("_", " ") : "Request could not be completed");
  }
  return data;
}
const dollars = (cents: number) =>
  (cents / 100).toLocaleString("en-US", { style: "currency", currency: "USD" });

function tokenRates(quote: PrepaidQuote) {
  return `Per million tokens: input ${quote.inputRate}, cache read ${quote.cacheReadRate}, cache write ${quote.cacheWriteRate}, output ${quote.outputRate} points.`;
}

export function PrepaidWallet({ userId, returnOrder, expectsGrant }: { userId: string; returnOrder?: string; expectsGrant?: boolean }) {
  const wallet = useQuery({
    queryKey: prepaidWalletQueryKey(userId),
    queryFn: async () => prepaidStatusSchema.parse(await walletRequest(userId, "status")),
    refetchInterval: (query) =>
      query.state.data?.wallet?.runs.some((r) => r.state === "held") ||
      query.state.data?.wallet?.refunds.some((r) => r.state === "pending")
        ? 5_000
        : expectsGrant || query.state.data?.wallet?.subscriptionGrants.length ? 30_000 : false,
  });
  const [selected, setSelected] = useState("");
  const [prompt, setPrompt] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const active = useRef(true);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  const keys = useRef(new Map<string, string>());
  const { refetch } = wallet;
  useEffect(() => {
    if (!returnOrder) return;
    let mounted = true;
    void walletRequest(userId, "reconcile", { orderId: returnOrder })
      .then(() => {
        if (mounted) void refetch();
      })
      .catch(() => {
        if (mounted) setError("Payment confirmation is pending. Refresh to check again.");
      });
    return () => {
      mounted = false;
    };
  }, [returnOrder, refetch, userId]);

  const catalog = wallet.data?.catalog;
  const balance = wallet.data?.wallet;
  const assistantTariff = wallet.data?.subscriptionTariff;
  const quote = catalog?.quotes.find((q) => q.quoteId === selected) ?? catalog?.quotes[0];
  async function submit(operation: string, action: (id: string) => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const hash = await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(JSON.stringify([userId, operation])),
      );
      if (!active.current) return;
      const storageKey =
        "prepaid-request-" + Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join("");
      let key = keys.current.get(storageKey);
      try {
        key ??= window.sessionStorage.getItem(storageKey) ?? undefined;
      } catch {
        /* Private browsing can disable storage. */
      }
      key ??= crypto.randomUUID();
      keys.current.set(storageKey, key);
      try {
        window.sessionStorage.setItem(storageKey, key);
      } catch {
        /* The in-memory key still protects retries. */
      }
      await action(key);
      keys.current.delete(storageKey);
      try {
        window.sessionStorage.removeItem(storageKey);
      } catch {
        /* Session storage was unavailable. */
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "Request could not be completed");
    } finally {
      if (active.current) {
        await refetch();
        setBusy(false);
      }
    }
  }
  function buy() {
    if (!catalog) return;
    void submit("buy:" + catalog.version, async (requestId) => {
      const data = z
        .object({ url: z.url().nullable(), status: z.string() })
        .parse(await walletRequest(userId, "checkout", { requestId, packVersion: catalog.version }));
      if (!active.current) return;
      if (data.url) {
        window.location.assign(data.url);
        return;
      }
      setNotice("Payment status: " + data.status);
    });
  }
  function send(event: FormEvent) {
    event.preventDefault();
    if (!quote || !prompt.trim()) return;
    void submit(JSON.stringify(["text", quote.quoteId, prompt]), async (requestId) => {
      const data = z.object({ status: z.string() }).parse(
        await walletRequest(userId, "text", {
          requestId,
          quoteId: quote.quoteId,
          prompt: prompt.trim(),
        }),
      );
      setNotice(
        data.status === "pending"
          ? "Your request is awaiting confirmation."
          : data.status === "waived"
            ? "No points charged."
            : data.status === "failed"
              ? "Request failed."
              : "Answer saved below.",
      );
      setPrompt("");
    });
  }
  function refund(event: FormEvent<HTMLFormElement>, orderId: string) {
    event.preventDefault();
    const cents = Number(new FormData(event.currentTarget).get("cents"));
    void submit(JSON.stringify(["refund", orderId, cents]), async (requestId) => {
      const data = z
        .object({ status: z.string() })
        .parse(await walletRequest(userId, "refund", { orderId, amountCents: cents, requestId }));
      setNotice("Refund status: " + data.status);
    });
  }
  if (wallet.isError)
    return (
      <p role="alert">
        Text credit balance is unavailable.{" "}
        <Button variant="link" onClick={() => void refetch()}>
          Retry
        </Button>
      </p>
    );
  if (!catalog && !balance?.orders.length && !balance?.runs.length && !balance?.subscriptionGrants.length && !expectsGrant) return null;
  return (
    <Card className="mt-6 space-y-5 p-6 sm:p-8">
      <div>
        <h2 className="text-xl font-semibold">Assistant credits</h2>
        {balance ? (
          <p className="mt-1">
            Available <strong>{formatPrepaidPoints(balance.availableAtomic)}</strong> points
            {balance.heldAtomic !== "0" && <> · {formatPrepaidPoints(balance.heldAtomic)} on hold</>}
          </p>
        ) : wallet.isPending && <p role="status">Checking credit balance…</p>}
      </div>
      {expectsGrant && !wallet.isPending && !balance?.subscriptionGrants.length && (
        <p className="text-sm">Monthly points become available when your subscription invoice is paid.</p>
      )}
      {!!balance?.subscriptionGrants.length && (
        <section>
          <h3 className="font-semibold">Monthly subscription points</h3>
          {balance.subscriptionGrants.map((grant, index) => (
            <p key={grant.start + grant.plan + index} className="mt-1 text-sm">
              {formatPrepaidPoints(grant.availableAtomic)} of {formatPrepaidPoints(grant.pointsAtomic)} points available
              {" · Expires "}<time dateTime={grant.end}>{new Date(grant.end).toLocaleString()}</time>
            </p>
          ))}
          <p className="mt-1 text-sm text-muted-foreground">
            Assistant conversations use these points. Each model call is billed from its reported token usage.
          </p>
          {assistantTariff && (
            <p className="mt-1 text-sm text-muted-foreground">
              {assistantTariff.model} · {tokenRates(assistantTariff)} Up to {assistantTariff.maxPoints} points per model call.
            </p>
          )}
        </section>
      )}
      {catalog && (
        <div>
          <Button disabled={busy} onClick={buy}>
            Buy {catalog.packPoints} points for {dollars(catalog.packCents)}
          </Button>
          <p className="mt-2 text-sm text-muted-foreground">Points from this one-time purchase do not expire.</p>
        </div>
      )}
      {catalog && quote && (
        <form onSubmit={send} className="grid gap-3 border-t pt-4">
          <h3 className="font-semibold">Ask a text question</h3>
          <label>
            Model{" "}
            <select
              className="rounded border p-2"
              value={quote.quoteId}
              onChange={(e) => setSelected(e.target.value)}
            >
              {catalog.quotes.map((q) => (
                <option key={q.quoteId} value={q.quoteId}>
                  {q.model} · {q.provider}
                </option>
              ))}
            </select>
          </label>
          <p className="text-sm text-muted-foreground">
            {tokenRates(quote)}
          </p>
          <label className="grid gap-1">
            Question
            <textarea
              className="rounded border p-2"
              rows={3}
              maxLength={8000}
              required
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
            />
          </label>
          <Button type="submit" className="justify-self-start" disabled={busy || !prompt.trim()}>
            Send · up to {quote.maxPoints} points
          </Button>
        </form>
      )}
      {notice && <p role="status">{notice}</p>}
      {error && <p role="alert">{error}</p>}
      {!!balance?.runs.length && (
        <section>
          <h3 className="font-semibold">Recent usage</h3>
          {balance.runs.map((run) => (
            <details key={run.key} className="border-b py-2">
              <summary>
                {run.state === "held" ? "Awaiting confirmation" : run.answer ? "Answer" : run.state === "settled" ? "Model call" : "Released"} ·{" "}
                {formatPrepaidPoints(run.chargedAtomic)} points
              </summary>
              <p className="mt-1 text-sm text-muted-foreground">
                {run.model}
                {run.tokens && (
                  <>
                    {" "}
                    · {run.tokens.input} input, {run.tokens.cacheRead} cache read, {run.tokens.cacheWrite}{" "}
                    cache write, {run.tokens.output} output tokens
                  </>
                )}
                {run.waived && <> · Charge waived</>}
              </p>
              {run.answer && <p className="mt-2 whitespace-pre-wrap break-words">{run.answer}</p>}
            </details>
          ))}
        </section>
      )}
      {!!balance?.orders.length && (
        <section>
          <h3 className="font-semibold">Point purchases</h3>
          {balance.orders.map((order) => (
            <div key={order.id} className="grid gap-2 border-b py-3">
              <p>
                {formatPrepaidPoints(order.pointsAtomic)} points · {dollars(order.amountCents)} ·{" "}
                {order.paid ? "Paid" : order.checkoutExpired ? "Checkout closed" : "Awaiting payment"}
              </p>
              {balance.refunds
                .filter((r) => r.orderId === order.id)
                .map((r) => (
                  <p key={r.id} className="text-sm">
                    Refund {dollars(r.amountCents)} · {r.state}
                  </p>
                ))}
              {order.refundableCents > 0 && (
                <form className="flex flex-wrap items-center gap-2" onSubmit={(e) => refund(e, order.id)}>
                  <label>
                    Refund in US cents{" "}
                    <input
                      name="cents"
                      className="w-24 rounded border px-2 py-1"
                      type="number"
                      required
                      min={1}
                      step={1}
                      max={order.refundableCents}
                      defaultValue={order.refundableCents}
                      key={order.refundableCents}
                    />
                  </label>
                  <Button type="submit" variant="outline" disabled={busy}>
                    Refund unused points
                  </Button>
                  <span className="text-sm text-muted-foreground">
                    Up to {dollars(order.refundableCents)}
                  </span>
                </form>
              )}
            </div>
          ))}
        </section>
      )}
    </Card>
  );
}
