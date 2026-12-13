import { reportDay, reportPeriod, salesInput, shiftDay, SALES_ZONE, type ReportZone, type SalesInput } from "@northwind/env/admin-reporting";
import { Button } from "@northwind/ui/components/button";
import { Input } from "@northwind/ui/components/input";
import { Skeleton } from "@northwind/ui/components/skeleton";
import { cn } from "@northwind/ui/lib/utils";
import { CalendarDays, RefreshCw, type LucideIcon } from "lucide-react";
import { useId, useState, type ReactNode } from "react";

export const panel = "min-w-0 rounded-xl border bg-card text-card-foreground shadow-xs";
export const selectClass = "h-9 min-w-0 max-w-full rounded-lg border bg-card px-3 text-sm text-foreground";
export const muted = "text-xs leading-5 text-muted-foreground";

export function SectionHeader({ title, description, children }: { title: string; description: string; children?: ReactNode }) {
  return (
    <header className="flex flex-wrap items-start justify-between gap-4">
      <div>
        <h1 className="text-3xl font-semibold tracking-tight">{title}</h1>
        <p className="mt-1.5 text-sm leading-6 text-muted-foreground">{description}</p>
      </div>
      {children}
    </header>
  );
}

export function Metric({ label, value, note, icon: Icon }: { label: string; value: ReactNode; note: ReactNode; icon: LucideIcon }) {
  return (
    <div className={cn(panel, "flex flex-col gap-2.5 p-5")}>
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-sm font-medium">{label}</h2>
        <Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      </div>
      <div className="break-words text-[1.7rem] font-semibold leading-tight tracking-tight tabular-nums">{value}</div>
      <div className={cn(muted, "mt-auto")}>{note}</div>
    </div>
  );
}

export function Pending({ label }: { label: string }) {
  return <div role="status" className="min-w-0"><span className="sr-only">{label}</span><Skeleton className="h-36 w-full rounded-xl" /></div>;
}

export function ReportError({ retry, label }: { retry: () => unknown; label: string }) {
  return (
    <div className={cn(panel, "flex flex-wrap items-center justify-between gap-3 p-5")} role="alert">
      <p className="text-sm">{label} could not be loaded.</p>
      <Button size="sm" variant="outline" onClick={() => void retry()}><RefreshCw aria-hidden /> Retry</Button>
    </div>
  );
}

export function ReportPeriodPicker({ value, onChange, zone = SALES_ZONE }: {
  value: SalesInput; onChange: (next: SalesInput) => void; zone?: ReportZone;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [warning, setWarning] = useState("");
  const max = shiftDay(reportDay(new Date(), zone), -1);
  const selected = value.from ? undefined : value.period ?? "30d";
  return (
    <div className="flex max-w-full flex-col gap-3">
      <div className="inline-flex w-fit flex-wrap items-center gap-1 rounded-lg border bg-card p-1" role="group" aria-label="Report period">
        {reportPeriod.options.map((period) => (
          <button key={period} type="button" aria-pressed={period === selected && !open}
            onClick={() => {
              setOpen(false);
              onChange({ ...value, from: undefined, to: undefined, period });
            }}
            className="min-h-8 rounded-md px-3 text-xs font-medium text-muted-foreground hover:bg-muted aria-pressed:bg-secondary aria-pressed:text-foreground">
            {period}
          </button>
        ))}
        <button type="button" aria-expanded={open} aria-controls={id} onClick={() => { setWarning(""); setOpen(!open); }}
          className={cn("flex min-h-8 items-center gap-2 rounded-md px-3 text-xs font-medium hover:bg-muted", (open || value.from) && "bg-secondary")}>
          <CalendarDays aria-hidden className="size-4" />{value.from ? `${value.from} – ${value.to}` : "Custom"}
        </button>
      </div>
      {open && (
        <form id={id} className={cn(panel, "flex flex-wrap items-end gap-3 p-3 text-xs")} onSubmit={(event) => {
          event.preventDefault();
          const form = new FormData(event.currentTarget);
          const next = salesInput.safeParse({ ...value, period: undefined, from: form.get("from"), to: form.get("to") });
          if (!next.success) { setWarning(next.error.issues[0]!.message); return; }
          onChange(next.data);
          setOpen(false);
        }}>
          <label className="grid gap-1">From<Input type="date" required name="from" max={max} defaultValue={value.from ?? shiftDay(max, -29)} /></label>
          <label className="grid gap-1">Through<Input type="date" required name="to" max={max} defaultValue={value.to ?? max} /></label>
          <Button type="submit" size="sm">Apply</Button>
          {warning && <span className="w-full text-destructive" role="alert">{warning}</span>}
        </form>
      )}
    </div>
  );
}

/** Format the full decimal amount, including meaningful fractions beyond two digits. */
export function amountLabel(amount: string | null | undefined, currency: string) {
  if (amount == null) return "—";
  const [whole, fraction] = amount.split(".");
  const digits = BigInt(whole!.replace("-", "")).toLocaleString("en-US");
  const decimal = (fraction ?? "").replace(/0+$/, "");
  const places = new Intl.NumberFormat("en-US", { style: "currency", currency }).resolvedOptions().minimumFractionDigits ?? 2;
  const suffix = decimal.padEnd(places, "0");
  return `${amount.startsWith("-") ? "−" : ""}${currency} ${digits}${suffix ? "." + suffix : ""}`;
}
