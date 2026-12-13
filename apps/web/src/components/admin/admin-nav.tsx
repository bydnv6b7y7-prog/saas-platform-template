import { Button } from "@northwind/ui/components/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from "@northwind/ui/components/dialog";
import { Input } from "@northwind/ui/components/input";
import { cn } from "@northwind/ui/lib/utils";
import { useMutation } from "@tanstack/react-query";
import { Link, useLocation } from "@tanstack/react-router";
import { ArrowLeft, ArrowUpRight, Layers3, Menu, PanelLeft, Search, X } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";

import type { AppUser } from "@/components/app-shell";
import UserMenu from "@/components/user-menu";
import { adminPages, type AdminAccess } from "@/lib/admin-pages";
import { brandName } from "@/lib/brand";
import { productHome } from "@/product";
import { useTRPC } from "@/utils/trpc";

function Navigation({ access, compact = false, close }: { access: AdminAccess; compact?: boolean; close?: () => void }) {
  const pages = adminPages(access);
  return (
    <nav aria-label="Administration" className="flex h-full min-h-0 flex-col">
      <div className={cn("flex h-16 shrink-0 items-center gap-3 border-b px-5", compact && "justify-center px-0")}>
        <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-primary text-primary-foreground">
          <Layers3 className="size-4" aria-hidden />
        </span>
        <span className={cn("truncate font-semibold tracking-tight", compact && "sr-only")}>{brandName}</span>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-5">
        {pages.map(({ to, label, icon: Icon, section }, i) => (
          <div key={to}>
            {section !== pages[i - 1]?.section && (
              compact ? <div className={cn("my-3", i > 0 && "border-t")} /> :
                <p className="mb-2 mt-6 px-3 text-[11px] font-medium uppercase tracking-[.12em] text-muted-foreground">{section}</p>
            )}
            <Link to={to} title={compact ? label : undefined} onClick={close}
              activeOptions={{ exact: true, includeSearch: false }}
              className={cn("mb-1 flex min-h-10 items-center gap-3 rounded-lg px-3 text-sm transition-colors",
                compact && "justify-center px-0")}
              activeProps={{ className: "bg-accent font-medium text-foreground" }}
              inactiveProps={{ className: "text-muted-foreground hover:bg-muted hover:text-foreground" }}>
              <Icon aria-hidden className="size-[17px] shrink-0" /><span className={compact ? "sr-only" : undefined}>{label}</span>
            </Link>
          </div>
        ))}
      </div>
      <div className="border-t p-3">
        <Link to={productHome.to} onClick={close} title="Back to product"
          className={cn("flex min-h-11 items-center gap-3 rounded-lg px-3 text-sm text-muted-foreground hover:bg-accent hover:text-foreground",
            compact && "justify-center px-0")}>
          <ArrowLeft className="size-4" aria-hidden /><span className={compact ? "sr-only" : undefined}>Back to product</span>
        </Link>
      </div>
    </nav>
  );
}

function CommandMenu({ access, close, input }: { access: AdminAccess; close: () => void; input: React.RefObject<HTMLInputElement | null> }) {
  const trpc = useTRPC();
  const [term, setTerm] = useState("");
  const search = useMutation(trpc.adminReports.lookup.mutationOptions({ retry: false }));
  const result = search.data;
  const pages = adminPages(access).filter(({ label }) => label.toLowerCase().includes(term.trim().toLowerCase()));
  const user = result?.person?.id ?? result?.payment?.userId ?? result?.order?.userId;
  return (
    <>
      <div className="mb-3 flex items-center justify-between">
        <DialogTitle className="font-semibold">Find in admin</DialogTitle>
        <DialogClose render={<Button variant="ghost" size="icon-xs" aria-label="Close search" />}><X aria-hidden /></DialogClose>
      </div>
      <DialogDescription className="mb-4 text-sm text-muted-foreground">
        Filter pages or submit an exact account ID, email, flag key{access.transactions ? ", order ID or payment reference" : ""}.
      </DialogDescription>
      <form className="flex gap-2" onSubmit={(event) => {
        event.preventDefault();
        if (!term.trim() || search.isPending) return;
        search.mutate({ term: term.trim() });
      }}>
        <Input ref={input} aria-label="Search admin" autoComplete="off" maxLength={254} value={term}
          onChange={(event) => { setTerm(event.target.value); search.reset(); }} placeholder="Search pages and records" />
        <Button disabled={search.isPending || !term.trim()} type="submit" size="sm">{search.isPending ? "Looking…" : "Find"}</Button>
      </form>
      <div className="mt-3 max-h-[min(50dvh,26rem)] overflow-y-auto text-sm">
        {search.isError && <p role="alert" className="p-2 text-destructive">Lookup failed. Try again.</p>}
        {result && (
          <div className="mb-2 grid gap-3 rounded-lg bg-muted p-3" role="status">
            {result.flag && <Link onClick={close} to="/admin/features" search={{ flag: result.flag.key, archived: result.flag.archived || undefined }} className="underline">{result.flag.name}{result.flag.archived && " (archived)"}</Link>}
            {result.order && <p>Point pack · {result.order.credited ? "Fulfilled" : result.order.confirmedAt ? "Awaiting credit" : "Payment unconfirmed"}</p>}
            {result.payment && <p>{result.payment.exact ? "Exact match" : "Latest related record"} · {result.payment.day} · {result.payment.product} · {result.payment.kind} {result.payment.amount} {result.payment.currency}</p>}
            {user && <Link to="/admin/users" onClick={close} search={{ id: user }} className="underline">Open {result.person?.name ?? "account"}</Link>}
            {!user && !result.flag && !result.payment && !result.order && <p>No matching records.</p>}
          </div>
        )}
        {pages.map(({ label, to, icon: Icon }) => (
          <Link key={to} to={to} onClick={close} className="flex min-h-11 items-center gap-3 rounded-lg px-3 hover:bg-accent focus-visible:bg-accent">
            <Icon aria-hidden className="size-4 text-muted-foreground" />{label}
            <ArrowUpRight aria-hidden className="ml-auto size-4 text-muted-foreground" />
          </Link>
        ))}
      </div>
    </>
  );
}

export function AdminFrame({ user, access, children }: { user: AppUser; access: AdminAccess; children: ReactNode }) {
  const [compact, setCompact] = useState(false);
  const [drawer, setDrawer] = useState(false);
  const [command, setCommand] = useState(false);
  const drawerButton = useRef<HTMLButtonElement>(null);
  const findButton = useRef<HTMLButtonElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const path = useLocation({ select: (location) => location.pathname.replace(/\/$/, "") });
  const page = adminPages(access).find(({ to }) => to === path);
  useEffect(() => {
    const handle = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k" && !event.repeat) {
        if (document.querySelector('[role="dialog"]') && !command) return;
        event.preventDefault();
        setCommand((open) => !open);
      }
    };
    window.addEventListener("keydown", handle);
    return () => window.removeEventListener("keydown", handle);
  }, [command]);
  return (
    <div className="flex min-h-svh min-w-0 bg-background">
      <aside className={cn("sticky top-0 hidden h-svh shrink-0 border-r bg-card lg:block", compact ? "w-[4.5rem]" : "w-60")}>
        <Navigation access={access} compact={compact} />
      </aside>
      <div className="min-w-0 flex-1">
        <header className="flex h-16 items-center gap-3 border-b bg-card px-4 sm:px-6 lg:px-8">
          <Button ref={drawerButton} variant="ghost" size="icon-sm" className="lg:hidden" aria-label="Open navigation" onClick={() => setDrawer(true)}>
            <Menu aria-hidden />
          </Button>
          <Button variant="ghost" size="icon-sm" className="-ml-2 hidden lg:inline-flex" aria-label={compact ? "Expand sidebar" : "Collapse sidebar"}
            aria-expanded={!compact} onClick={() => setCompact(!compact)}><PanelLeft aria-hidden /></Button>
          <span className="hidden h-4 border-l sm:block" />
          <span className="hidden text-sm text-muted-foreground sm:inline">Admin</span>
          <span className="hidden text-muted-foreground sm:inline" aria-hidden>/</span>
          <span className="truncate text-sm font-medium">{page?.label ?? "Workspace"}</span>
          <div className="ml-auto flex items-center gap-2 sm:gap-4">
            <span className="hidden items-center gap-2 text-xs capitalize text-muted-foreground md:flex">
              <span className={cn("size-1.5 rounded-full", access.environment === "production" ? "bg-success" : "bg-muted-foreground")} />{access.environment}
            </span>
            <Button ref={findButton} variant="outline" size="sm" aria-keyshortcuts="Control+k Meta+k"
              onClick={() => setCommand(true)} className="gap-2 border-border bg-background text-muted-foreground sm:w-48 sm:justify-start">
              <Search aria-hidden /><span className="sr-only sm:not-sr-only">Search admin</span>
              <kbd className="ml-auto hidden rounded border bg-card px-1.5 py-0.5 text-[11px] sm:inline">⌘ K</kbd>
            </Button>
            <UserMenu user={user} isAdmin={false} />
          </div>
        </header>
        <div id="main-content" tabIndex={-1} className="mx-auto min-w-0 max-w-[1440px] px-4 py-6 outline-none sm:px-6 sm:py-8 lg:px-8 xl:px-10">
          {children}
        </div>
      </div>
      <Dialog open={drawer} onOpenChange={setDrawer}>
        <DialogContent finalFocus={drawerButton} className="inset-y-0 left-0 h-dvh max-h-none w-72 max-w-[85vw] translate-x-0 translate-y-0 rounded-none border-0 bg-card p-0 sm:p-0">
          <DialogTitle className="sr-only">Admin navigation</DialogTitle>
          <DialogClose className="absolute right-4 top-4" render={<Button size="icon-xs" variant="ghost" aria-label="Close navigation" />}><X aria-hidden /></DialogClose>
          <Navigation access={access} close={() => setDrawer(false)} />
        </DialogContent>
      </Dialog>
      <Dialog open={command} onOpenChange={setCommand}>
        <DialogContent initialFocus={input} finalFocus={findButton} className="max-w-xl gap-4 p-5 sm:p-5">
          <CommandMenu access={access} close={() => setCommand(false)} input={input} />
        </DialogContent>
      </Dialog>
    </div>
  );
}
