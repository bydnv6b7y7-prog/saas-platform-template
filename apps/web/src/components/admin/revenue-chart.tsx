import { channelNames, type SalesChannel, type SalesInput } from "@northwind/env/admin-reporting";
import { Badge } from "@northwind/ui/components/badge";
import { cn } from "@northwind/ui/lib/utils";
import { Link, useNavigate } from "@tanstack/react-router";
import { ArrowUpRight, ChartColumn } from "lucide-react";
import { useId, useRef, useState, useEffect } from "react";

import type { AdminOutputs } from "@/lib/admin-pages";
import { formatUtcDate, formatUtcDateTime } from "@/lib/format";
import { amountLabel, muted, panel } from "./report-controls";

type SalesData = AdminOutputs["adminReports"]["sales"];
const colors = { subscription: "var(--chart-3)", apple: "var(--chart-1)", pack: "var(--chart-5)" };
const axis = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2, notation: "compact" });
const label = (day: string) => formatUtcDate(day, { year: false });
const tableCols = ["gross", "refund", "reversal", "net"] as const;
const headings = { gross: "Sales", refund: "Refunds", reversal: "Reversals", net: "Net sales" };
type Props = { data: SalesData; filter: SalesInput; details: boolean };

function Plot({ data, filter, details }: Props) {
  const id = useId();
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(760);
  const [focus, setFocus] = useState<number | null>(null);
  const navigate = useNavigate();
  useEffect(() => {
    const el = box.current!;
    const observer = new ResizeObserver(([size]) => setWidth(Math.max(240, Math.round(size!.contentRect.width))));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const days = data.days;
  const high = Math.max(0, ...days.map((day) => Math.max(Number(day.amounts?.gross ?? 0), Number(day.amounts?.net ?? 0))));
  const low = Math.min(0, ...days.map((day) => Number(day.amounts?.net ?? 0)));
  const step = (high - low || 1) / 4;
  const magnitude = 10 ** Math.floor(Math.log10(step));
  const tick = (step / magnitude <= 2 ? 2 : step / magnitude <= 5 ? 5 : 10) * magnitude;
  const top = Math.max(1, Math.ceil(high / tick));
  const bottom = Math.floor(low / tick);
  const left = 58, right = width - 12, height = 222;
  const stride = (right - left) / days.length;
  const bar = Math.min(44, stride * 0.68);
  const x = (i: number) => left + (i + 0.5) * stride;
  const y = (value: number) => 12 + (top - value / tick) / (top - bottom) * height;
  const every = Math.ceil(days.length / Math.max(2, Math.floor((right - left) / 74)));
  const current = focus == null ? null : days[focus];
  return (
    <div className="relative mt-4" ref={box} onMouseLeave={() => setFocus(null)}>
      <svg width="100%" height="276" viewBox={`0 0 ${width} 276`} role="img" aria-labelledby={id}>
        <title id={id}>Daily sales by channel and net sales in {data.currency}. Missing days are gaps. A data table follows.</title>
        {Array.from({ length: top - bottom + 1 }, (_, i) => top - i).map((index) => (
          <g key={index}>
            <line x1={left} x2={right} y1={y(index * tick)} y2={y(index * tick)} stroke="var(--border)" strokeDasharray={index ? "3 4" : undefined} />
            <text x={left - 10} y={y(index * tick) + 4} textAnchor="end" fontSize="11" fill="var(--muted-foreground)">{axis.format(index * tick)}</text>
          </g>
        ))}
        {days.map(({ amounts, day, complete }, i) => {
          let from = 0;
          return <g key={day}>
            {focus === i && <rect x={x(i) - stride / 2} y={8} width={stride} height={height + 8} fill="var(--accent)" />}
            {amounts && data.channels.map((channel) => {
              const value = Number(amounts[channel]);
              from += value;
              return value ? <rect key={channel} x={x(i) - bar / 2} y={y(from)} width={bar}
                height={Math.max(0, y(from - value) - y(from))} fill={colors[channel]} opacity={complete ? 1 : .56} /> : null;
            })}
            {!complete && <line x1={x(i) - bar / 2} x2={x(i) + bar / 2} y1={241} y2={241} stroke="var(--muted-foreground)" strokeWidth={2} />}
            {i % every === 0 && x(i) < width - 23 && <text x={x(i)} y="263" textAnchor="middle" fill="var(--muted-foreground)" fontSize="11">{label(day)}</text>}
          </g>;
        })}
        {days.map(({ amounts, day, complete }, i) => {
          if (!amounts) return null;
          const prior = days[i - 1];
          const cy = y(Number(amounts.net));
          return <g key={day}>
            {prior?.amounts && <line x1={x(i - 1)} x2={x(i)} y1={y(Number(prior.amounts.net))} y2={cy}
              stroke="var(--foreground)" strokeWidth="2" strokeDasharray={complete && prior.complete ? undefined : "4 3"} />}
            {(days.length <= 32 || focus === i || !prior?.amounts) &&
              <circle cx={x(i)} cy={cy} r={focus === i ? 4 : 2.5} fill="var(--foreground)" stroke="var(--card)" strokeWidth={1} />}
          </g>;
        })}
        {days.map(({ amounts, day }, i) => (
          <rect key={day} x={x(i) - stride / 2} y={0} width={stride} height={244} fill="transparent"
            onMouseEnter={() => setFocus(i)} className={details && amounts ? "cursor-pointer" : undefined}
            onClick={() => {
              if (details && amounts) void navigate({ to: "/admin/transactions", search: { ...filter, currency: data.currency, day } });
              else setFocus(i);
            }} />
        ))}
      </svg>
      {current && focus !== null && (
        <div className="pointer-events-none absolute top-2 z-10 grid min-w-40 gap-1.5 rounded-lg border bg-popover px-3.5 py-3 text-xs text-popover-foreground shadow-md"
          style={x(focus) < width * .5 ? { right: 0 } : { left: 0 }}>
          <strong>{current.day} · PT</strong>
          {current.amounts && tableCols.map((key) => <div key={key} className="flex justify-between gap-3"><span>{headings[key]}</span>
            <span className="tabular-nums">{amountLabel(current.amounts![key], data.currency)}</span></div>)}
          {!current.complete && <span>Missing · {current.missing.join(", ")}</span>}
        </div>
      )}
    </div>
  );
}

export function RevenueChart({ data, filter, details, overview = false }: Props & { overview?: boolean }) {
  filter = { ...filter, period: undefined, from: data.from, to: data.to };
  const drill = (day: string, channel?: SalesChannel) => ({ ...filter, currency: data.currency, day, channel: channel ?? filter.channel });
  return (
    <section className={cn(panel, "overflow-hidden")} aria-label="Revenue trend">
      <div className="p-5 sm:p-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold tracking-tight">Sales trend</h2>
            <p className={muted}>{data.from} – {data.to} · Pacific time · {data.currency}</p>
          </div>
          {overview ? <Link to="/admin/revenue" search={{ ...filter, currency: data.currency }} className="flex items-center gap-1 text-sm font-medium hover:underline">
            Revenue report <ArrowUpRight aria-hidden className="size-4" />
          </Link> : <Badge variant={data.status === "complete" ? "success" : "secondary"}>{data.verified}/{data.days.length} days verified</Badge>}
        </div>
        {data.to < data.requestedTo && <p className={muted + " mt-3"}>The latest complete day is {data.to}. Later days are awaiting reconciliation.</p>}
        {data.days.some((row) => row.amounts) ? (
          <>
            <div className="mt-5 flex flex-wrap gap-x-5 gap-y-2 text-xs">
              {data.channels.filter((key) => !filter.channel || key === filter.channel).map((key) => (
                <span key={key} className="flex items-center gap-2"><span className="size-2.5 rounded-sm" style={{ backgroundColor: colors[key] }} />{channelNames[key]}</span>
              ))}
              <span className="flex items-center gap-2"><span className="h-0.5 w-3.5 bg-foreground" />Net sales</span>
            </div>
            <Plot data={data} filter={filter} details={details} />
            <p className={muted}>{data.status === "complete" ? "All selected days reconciled." :
              `Only observed amounts shown. Marks below the chart indicate missing or unverified days (${data.verified} of ${data.days.length} verified).`}
              {data.updatedAt && ` Updated ${formatUtcDateTime(data.updatedAt)}.`}</p>
          </>
        ) : (
          <div className="flex min-h-60 flex-col items-center justify-center gap-2 text-center">
            <ChartColumn aria-hidden className="mb-2 size-7 text-muted-foreground" />
            <h3 className="font-medium">{!data.production ? "Production sales only" : data.status === "disabled" ? "No active sales channel" : "Awaiting sales data"}</h3>
            <p className="max-w-sm text-sm leading-6 text-muted-foreground">{!data.production ? "Test payments and sandbox purchases are excluded." :
              data.unavailable.length ? `Check reporting access for ${data.unavailable.join(", ")}.` :
              "Connect a sales channel and reconcile a completed day to see sales here."}</p>
          </div>
        )}
      </div>
      {data.sources.length > 0 && (
        <details className="border-t text-sm">
          <summary className="cursor-pointer px-5 py-4 font-medium sm:px-6">Daily amounts and coverage</summary>
          <div className="max-h-96 overflow-auto">
            <table className="w-full whitespace-nowrap text-right text-xs tabular-nums">
              <caption className="sr-only">Daily sales in {data.currency} by channel. Incomplete days show known amounts only.</caption>
              <thead className="sticky top-0 bg-muted text-muted-foreground"><tr>
                <th className="px-5 py-3 text-left" scope="col">Day (PT)</th>
                {data.channels.filter((key) => !filter.channel || key === filter.channel).map((key) => <th key={key} scope="col" className="px-3">{channelNames[key]}</th>)}
                {tableCols.map((key) => <th key={key} scope="col" className="px-3">{headings[key]}</th>)}
                <th scope="col" className="px-5">Coverage</th>
              </tr></thead>
              <tbody className="divide-y">
                {data.days.map((row) => (
                  <tr key={row.day}>
                    <th scope="row" className="px-5 py-3 text-left font-medium">
                      {details && row.amounts ? <Link to="/admin/transactions" className="underline underline-offset-4" search={drill(row.day)}>{row.day}</Link> : row.day}
                    </th>
                    {data.channels.filter((key) => !filter.channel || key === filter.channel).map((key) => {
                      const value = row.amounts?.[key];
                      const unknown = row.missing.includes(key === "apple" ? "apple" : "stripe") && !Number(value);
                      return <td key={key} className="px-3">{unknown || !value ? "—" : details ?
                        <Link to="/admin/transactions" className="underline underline-offset-4" search={drill(row.day, key)}>{value}</Link> : value}</td>;
                    })}
                    {tableCols.map((key) => <td key={key} className="px-3">{row.amounts?.[key] ?? "—"}</td>)}
                    <td className="px-5">{row.complete ? "Verified" : `Missing · ${row.missing.join(", ")}`}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      )}
    </section>
  );
}
