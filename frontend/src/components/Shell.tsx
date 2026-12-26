"use client";

import { basePath } from "@/lib/base";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { BillingBanner, ChoosePlan } from "@/components/billing/Billing";
import { GaziLogo } from "@/components/GaziLogo";
import { Icon, type IconName } from "@/components/Icon";
import { errorMessage, type Campaign, type ReplyPage } from "@/lib/api";
import { useWorkspace } from "@/lib/workspace";
import { accountName, InboxContext, initials, useWorkspaceData } from "@/lib/workspace-data";

type Destination = { href: string; label: string; icon: IconName; group: string };
const NAV: Destination[] = [
  { href: "/overview", label: "Overview", icon: "overview", group: "Workspace" },
  { href: "/suppliers", label: "Suppliers", icon: "supplier", group: "Workspace" },
  { href: "/buyers", label: "Find buyers", icon: "search", group: "Workspace" },
  { href: "/leads", label: "Buyer database", icon: "buyers", group: "Workspace" },
  { href: "/campaigns", label: "Campaigns", icon: "campaign", group: "Outreach" },
  { href: "/replies", label: "Replies", icon: "inbox", group: "Outreach" },
  { href: "/assistant", label: "Ask GaziAI", icon: "sparkles", group: "Intelligence" },
  { href: "/reports", label: "Reports", icon: "reports", group: "Intelligence" },
  { href: "/settings", label: "Settings", icon: "settings", group: "Manage" },
  { href: "/admin", label: "Superuser", icon: "shield", group: "Manage" },
];

const railKey = `gazi${basePath}:compact-nav`;
const ROLE_LABEL = { owner: "Owner", admin: "Admin", member: "Member", viewer: "Viewer" } as const;

export function Shell({ children }: { children: ReactNode }) {
  const { me } = useWorkspace();
  return <WorkspaceFrame key={me.active_tenant_id}>{children}</WorkspaceFrame>;
}

function WorkspaceFrame({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const { me, active, billing, signOut, exitLogInAs, toast } = useWorkspace();
  const drawer = useRef<HTMLDialogElement>(null);
  const search = useRef<HTMLDialogElement>(null);
  const [searching, setSearching] = useState(false);
  const [compact, setCompact] = useState(false);
  useEffect(() => {
    try { setCompact(localStorage.getItem(railKey) === "1"); } catch { /* Storage may be disabled. */ }
  }, []);
  function toggleRail() {
    setCompact(!compact);
    try { localStorage.setItem(railKey, compact ? "0" : "1"); } catch { /* Keep the in-memory preference. */ }
  }
  const toggleLabel = compact ? "Expand sidebar" : "Collapse sidebar";
  const onAdmin = pathname.startsWith("/admin");
  const ungated = onAdmin || pathname.startsWith("/account");
  const noPlan = billing?.enabled && billing.access === "none";
  const needsPlan = noPlan && !ungated;
  const nav = NAV.filter((item) => item.href !== "/admin" || me.is_platform_admin);
  const current = nav.find((item) => pathname.startsWith(item.href));
  const title = pathname === "/campaigns/new" ? "New campaign" : current?.label ??
    (pathname.startsWith("/account") ? "Account" : "New workspace");
  const name = accountName(me.email) ?? me.email ?? "Account";
  const usage = billing?.tokens;
  const percent = usage && usage.cap > 0 ? Math.round(usage.used / usage.cap * 100) : null;
  const inbox = useWorkspaceData<ReplyPage>(noPlan || onAdmin ? null : "/v1/replies?view=waiting&limit=3");
  const { refresh } = inbox;
  const waiting = inbox.data?.waiting;

  useEffect(() => {
    if (onAdmin || noPlan) return;
    const check = () => { if (!document.hidden) refresh(); };
    const timer = window.setInterval(check, 60_000);
    document.addEventListener("visibilitychange", check);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", check);
    };
  }, [refresh, onAdmin, noPlan]);

  useEffect(() => {
    const desktop = window.matchMedia("(min-width: 861px)");
    const close = () => { if (desktop.matches) drawer.current?.close(); };
    desktop.addEventListener("change", close);
    return () => desktop.removeEventListener("change", close);
  }, []);

  useEffect(() => {
    function keyboard(event: KeyboardEvent) {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k" && !document.querySelector("dialog[open]")) {
        event.preventDefault();
        setSearching(true);
      }
    }
    if (!noPlan) document.addEventListener("keydown", keyboard);
    return () => document.removeEventListener("keydown", keyboard);
  }, [noPlan]);

  useEffect(() => {
    if (searching) search.current?.showModal();
  }, [searching]);

  const navigation = (
    <nav className="rail" aria-label="Main" onClick={(event) => {
      if ((event.target as Element).closest("a")) drawer.current?.close();
    }}>
      <div className="rail-brand">
        <Link href="/overview" className="wordmark"><GaziLogo /></Link>
        <button type="button" className="icon-action rail-toggle" title={toggleLabel}
          aria-label={toggleLabel} aria-expanded={!compact} onClick={toggleRail}>
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65"
            strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <rect x="2" y="4" width="20" height="16" rx="3" />
            <path d="M9 4v16" />
            <path d={compact ? "m14 9 3 3-3 3" : "m17 9-3 3 3 3"} />
          </svg>
        </button>
        <button type="button" className="icon-action mobile-only" aria-label="Close menu" onClick={() => drawer.current?.close()}>
          <Icon name="close" />
        </button>
      </div>
      <WorkspaceSwitcher />
      <div className="rail-nav">
        {nav.map((item, i) => (
          <div key={item.href}>
            {nav[i - 1]?.group !== item.group && <p className="rail-group">{item.group}</p>}
            <Link href={item.href} className="rail-link" title={compact ? item.label : undefined} aria-current={current === item ? "page" : undefined}>
              <Icon name={item.icon} />
              <span className="rail-label">{item.label}</span>
              {item.href === "/replies" && !!waiting && <span className="rail-count num">{waiting}</span>}
            </Link>
          </div>
        ))}
      </div>
      <div className="rail-foot">
        {percent !== null && !noPlan && (
          <Link className="rail-usage" href="/settings#ai-allowance">
            <span><strong>AI usage</strong><span className="num">{percent}%</span></span>
            <progress max="100" value={Math.min(percent, 100)} aria-label="AI usage" />
            <span>Monthly allowance</span>
          </Link>
        )}
        <div className="rail-person">
          <Link href="/account" title={me.email ?? "Account"} aria-label={`Account for ${name}`}>
            <span className="initials">{initials(name)}</span>
            <span><strong>{name}</strong>{active && <small>Workspace {ROLE_LABEL[active.role].toLowerCase()}</small>}</span>
          </Link>
          <button type="button" className="icon-action" title="Sign out" aria-label="Sign out" onClick={() => void signOut()}>
            <Icon name="signOut" />
          </button>
        </div>
      </div>
    </nav>
  );

  return (
    <div className="shell" data-compact={compact}>
      {navigation}
      <dialog className="nav-drawer" aria-label="Navigation" ref={drawer}
        onClick={(event) => { if (event.target === event.currentTarget) drawer.current?.close(); }}>
        {navigation}
      </dialog>
      <main className="main">
        <div className="workspace-head">
          <header className="topbar">
            <button type="button" className="icon-action mobile-only" aria-label="Open menu"
              aria-haspopup="dialog" onClick={() => drawer.current?.showModal()}>
              <Icon name="menu" size={19} />
            </button>
            <div className="workspace-crumb">
              <span>{active?.name ?? "Workspace"}</span>
              <span className="compact-name">Workspace</span>
              <span aria-hidden="true">/</span>
              <strong>{needsPlan ? "Subscription" : title}</strong>
            </div>
            {noPlan && <WorkspaceSwitcher />}
            {!noPlan && (
              <div className="topbar-actions">
                <div className="org-menu"><WorkspaceSwitcher /></div>
                <button type="button" className="topbar-search" aria-label="Search workspace" aria-haspopup="dialog"
                  aria-keyshortcuts="Meta+k Control+k" onClick={() => setSearching(true)}>
                  <Icon name="search" /><span>Search workspace</span><kbd>⌘ K</kbd>
                </button>
                <Link href="/assistant" className="ask-link" aria-label="Ask GaziAI">
                  <Icon name="sparkles" size={18} /><span>Ask GaziAI</span>
                </Link>
                <Link href="/replies" className="notifications" title="Replies to answer"
                  aria-label={waiting === undefined ? "Replies" : `${waiting} replies to answer`}>
                  <Icon name="bell" size={18} />{!!waiting && <i />}
                </Link>
                <Link href="/account" className="account-link" title={name} aria-label="Account">{initials(name)}</Link>
              </div>
            )}
          </header>
          {me.logged_in_as && (
            <div className="viewing-as" role="status">
              <span>
                Viewing as <strong>{me.logged_in_as}</strong>. You have owner rights here, and everything you change is
                recorded under your name.
              </span>
              <button
                type="button"
                className="btn"
                onClick={() => void exitLogInAs().catch((e: unknown) => toast(errorMessage(e), "error"))}
              >
                Exit
              </button>
            </div>
          )}
        </div>
        {!onAdmin && <BillingBanner />}
        <InboxContext.Provider value={inbox}>
          {needsPlan ? <ChoosePlan /> : children}
        </InboxContext.Provider>
      </main>
      <dialog className="workspace-search" ref={search} aria-label="Search workspace" onClose={() => setSearching(false)}
        onClick={(event) => { if (event.target === event.currentTarget) search.current?.close(); }}>
        {searching && !noPlan && <WorkspaceSearch destinations={nav} close={() => search.current?.close()} />}
      </dialog>
    </div>
  );
}

function WorkspaceSearch({ destinations, close }: { destinations: Destination[]; close: () => void }) {
  const [query, setQuery] = useState("");
  const term = query.trim();
  const campaigns = useWorkspaceData<Campaign[]>(term ? "/v1/campaigns" : null);
  const matches = (text: string) => text.toLowerCase().includes(term.toLowerCase());
  const results = destinations.filter((item) => matches(item.label));
  return (
    <div>
      <div className="search-head">
        <Icon name="search" size={20} />
        <input type="search" aria-label="Search pages, campaigns and buyers" placeholder="Search pages, campaigns and buyers"
          value={query} onChange={(e) => setQuery(e.target.value)} maxLength={200} />
        <button className="icon-action" type="button" aria-label="Close search" onClick={close}><Icon name="close" /></button>
      </div>
      <div className="search-links">
        {term && (
          <Link href={`/leads?q=${encodeURIComponent(term)}`} onClick={close}>
            <Icon name="buyers" />Search buyers for “{term}”
          </Link>
        )}
        {campaigns.data?.filter((c) => matches(c.name)).slice(0, 6).map((c) => (
          <Link key={c.id} href={`/campaigns/${c.id}`} onClick={close}><Icon name="campaign" />{c.name}</Link>
        ))}
        {campaigns.error && <p className="notice notice-error">{campaigns.error}</p>}
        {results.length > 0 && <p className="muted small">Go to</p>}
        {results.map((item) => (
          <Link key={item.href} href={item.href} onClick={close}><Icon name={item.icon} />{item.label}</Link>
        ))}
      </div>
    </div>
  );
}

function WorkspaceSwitcher() {
  const { me, active, switchTo, signOut } = useWorkspace();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const close = (event: MouseEvent | KeyboardEvent) => {
      if (event instanceof KeyboardEvent ? event.key === "Escape" : !ref.current?.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", close);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", close);
    };
  }, [open]);

  return (
    <div className="switcher" ref={ref}>
      <button
        type="button"
        className="switcher-button"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span>
          <span className="switcher-name">{active?.name ?? "No workspace"}</span>
          <span className="switcher-role">{active ? ROLE_LABEL[active.role] : ""}</span>
        </span>
        <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
          <path d="M3 4.5 6 7.5 9 4.5" fill="none" stroke="currentColor" strokeWidth="1.4" />
        </svg>
      </button>
      {open && (
        <div className="menu" role="menu">
          {me.workspaces
            .filter((w) => w.membership_status === "active")
            .map((w) => (
              <button
                key={w.tenant_id}
                type="button"
                role="menuitem"
                className="menu-item"
                aria-current={w.tenant_id === me.active_tenant_id}
                onClick={() => {
                  setOpen(false);
                  if (w.tenant_id !== me.active_tenant_id) void switchTo(w.tenant_id);
                }}
              >
                <span>{w.name}</span>
                <span className="muted small">{ROLE_LABEL[w.role]}</span>
              </button>
            ))}
          <div className="menu-rule" />
          <Link href="/workspaces/new" role="menuitem" className="menu-item" style={{ textDecoration: "none" }} onClick={() => setOpen(false)}>
            New workspace
          </Link>
          <button type="button" role="menuitem" className="menu-item" onClick={() => void signOut()}>
            Sign out
          </button>
        </div>
      )}
    </div>
  );
}
