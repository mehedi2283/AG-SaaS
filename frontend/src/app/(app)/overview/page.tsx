"use client";

import Link from "next/link";
import { useState } from "react";

import { Icon, type IconName } from "@/components/Icon";
import { SkeletonRows } from "@/components/Skeleton";
import type { BuyerOptions, Search, Summary } from "@/components/buyers/FindBuyers";
import { Outcomes } from "@/components/campaigns/Outcomes";
import type { Campaign, LeadPage } from "@/lib/api";
import { useWorkspace } from "@/lib/workspace";
import { accountName, initials, useInbox, useWorkspaceData } from "@/lib/workspace-data";

type Card = { icon: IconName; href: string; label: string; value?: number; hint: string };
type Action = { icon: IconName; href: string; label: string; hint: string };

function greeting(email: string | null) {
  const hour = new Date().getHours();
  const period = hour < 12 ? "morning" : hour < 18 ? "afternoon" : "evening";
  const first = accountName(email)?.split(" ")[0];
  return `Good ${period}${first ? ", " + first : ""}`;
}

export default function OverviewPage() {
  const { me, can } = useWorkspace();
  const suppliers = useWorkspaceData<BuyerOptions>("/v1/buyer-searches/options");
  const searches = useWorkspaceData<Summary[]>("/v1/buyer-searches");
  const campaigns = useWorkspaceData<Campaign[]>("/v1/campaigns");
  const buyers = useWorkspaceData<LeadPage>("/v1/leads?limit=1");
  const inbox = useInbox();
  const completed = searches.data?.filter((s) => s.status === "done");
  const [searchId, setSearchId] = useState("");
  const selected = completed?.find((s) => s.id === searchId) ?? completed?.[0];
  const research = useWorkspaceData<Search>(selected ? `/v1/buyer-searches/${selected.id}` : null);
  const sources = [suppliers, searches, campaigns, buyers, inbox, research];
  const issues = Array.from(new Set(sources.flatMap((s) => s.error ? [s.error] : [])));
  const loading = sources.some((s) => s.loading);
  const timestamps = sources.flatMap((s) => s.updated ? [s.updated.getTime()] : []);
  const updated = timestamps.length ? new Date(Math.min(...timestamps)) : null;
  const refresh = () => sources.forEach((s) => s.refresh());

  const connected = suppliers.data?.hubspot_connected;
  const supplierCount = connected ? suppliers.data?.suppliers.length : undefined;
  const waiting = inbox.data?.waiting;
  const bookings = campaigns.data?.reduce((sum, c) => sum + c.counts.bookings, 0);
  const [supplierId, setSupplierId] = useState("");
  const supplier = suppliers.data?.suppliers.find((item) => item.id === supplierId);
  const searchHref = supplier ? `/buyers?supplier=${encodeURIComponent(supplier.id)}` : "/buyers";
  const onboarding = connected === false || supplierCount === 0;
  const setupLink = connected === false && can("admin") ? "/settings" : "/suppliers";
  const member = can("member");
  const cards: Card[] = [
    { icon: "supplier", href: "/suppliers", label: "Suppliers", value: supplierCount, hint: connected === false ? "Connect HubSpot" : "From HubSpot" },
    { icon: "buyers", href: "/leads", label: "Buyer database", value: buyers.data?.total, hint: "Campaign contacts" },
    { icon: "inbox", href: "/replies", label: "Replies to answer", value: waiting, hint: waiting === 0 ? "All caught up" : "Awaiting review" },
    { icon: "calendar", href: "/reports", label: "Calls booked", value: bookings, hint: "Across campaigns" },
  ];
  const steps = [
    { label: "Suppliers", value: supplierCount, href: "/suppliers", hint: "Available" },
    { label: "Find buyers", value: searches.data?.length, href: "/buyers#searches", hint: "Recent searches" },
    { label: "Buyer database", value: buyers.data?.total, href: "/leads", hint: "Contacts" },
    { label: "Campaigns", value: campaigns.data?.length, href: "/campaigns", hint: "Total" },
    { label: "Replies", value: waiting, href: "/replies", hint: "To answer" },
  ];

  const actions: Action[] = [];
  const reply = inbox.data?.items[0];
  if (waiting && reply) {
    actions.push({
      label: `${waiting} buyer ${waiting === 1 ? "reply" : "replies"} to review`,
      hint: [reply.lead_company || reply.lead_name || reply.lead_email, reply.campaign_name].filter(Boolean).join(" · "),
      icon: "inbox", href: `/replies?reply=${reply.id}`,
    });
  }
  const duplicates = campaigns.data?.find((c) => c.counts.pending_duplicates > 0);
  if (duplicates) {
    actions.push({ label: "Review duplicate contacts", hint: duplicates.name, href: `/campaigns/${duplicates.id}`, icon: "buyers" });
  }
  const last = completed?.[0];
  if (last?.buyers) {
    actions.push({
      label: `${last.buyers} ${last.buyers === 1 ? "buyer" : "buyers"} in your latest search`,
      hint: `${last.supplier.name} · ${last.region}`, href: `/buyers?search=${last.id}`, icon: "target",
    });
  }
  if (connected === false) {
    actions.push({ label: can("admin") ? "Connect HubSpot" : "Set up suppliers", hint: "Bring in your supplier list", href: can("admin") ? "/settings" : "/suppliers", icon: "plug" });
  } else if (connected && supplierCount === 0) {
    actions.push({ label: "Add your first supplier", hint: "Manage your company list in HubSpot", href: "/suppliers", icon: "supplier" });
  } else if (connected && !last && searches.data && can("member")) {
    actions.push({ label: "Find potential buyers", hint: "Choose a supplier and a market", href: searchHref, icon: "search" });
  }
  const draft = campaigns.data?.find((c) => c.launch_status === "not_launched");
  if (draft && can("member")) {
    actions.push({ label: "Continue a draft campaign", hint: draft.name, href: `/campaigns/${draft.id}`, icon: "campaign" });
  } else if (campaigns.data?.length === 0 && can("admin") && supplierCount) {
    actions.push({ label: "Create a campaign", hint: "Choose your audience and sender", href: "/campaigns/new", icon: "campaign" });
  }

  return (
    <div className="page overview">
      <header className="page-head">
        <div>
          <h1 className="title">{greeting(me.email)}</h1>
          <p className="lede">Here’s what’s happening across your supplier-to-buyer pipeline.</p>
        </div>
        <div className="page-actions">
          {member && !!supplierCount ? (
            <label className="supplier-picker">
              <Icon name="supplier" />
              <select aria-label="Supplier for buyer research" value={supplier?.id ?? ""} onChange={(e) => setSupplierId(e.target.value)}>
                <option value="">Select supplier</option>
                {suppliers.data?.suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </select>
              <Icon name="down" size={13} />
            </label>
          ) : <Link href="/suppliers" className="btn"><Icon name="supplier" />Suppliers</Link>}
          <Link href={searchHref} className="btn btn-primary"><Icon name="search" />{member && !onboarding ? "Find buyers" : "View searches"}</Link>
        </div>
      </header>

      {issues.length > 0 && (
        <div className="notice notice-error" role="alert">
          {issues.map((error) => <p key={error}>{error}</p>)}
          <button className="link-button" type="button" onClick={refresh} disabled={loading}>Try again</button>
        </div>
      )}
      <section className="research-banner">
        <span className="icon-tile"><Icon name="sparkles" size={24} /></span>
        {onboarding ? (
          <>
            <div>
              <h2>Start with your supplier list.</h2>
              <p>{connected ? "Add companies to a supplier list in HubSpot, then refresh your directory." :
                can("admin") ? "Connect HubSpot to bring in suppliers and start your first buyer search." :
                  "Ask a workspace admin to connect HubSpot so your team can research buyers."}</p>
            </div>
            <Link className="btn" href={setupLink}><Icon name="plug" />{setupLink === "/settings" ? "Connect HubSpot" : "View suppliers"}</Link>
          </>
        ) : (
          <>
            <div>
              <h2>Find the right buyers for {supplier?.name ?? "your supplier"}.</h2>
              <p>Explore potential buyers in a region and review the evidence behind each match.</p>
            </div>
            <Link className="btn" href={searchHref}><Icon name="search" />{member ? "Start buyer research" : "View buyer research"}</Link>
          </>
        )}
      </section>
      <div className="overview-stats">
        {cards.map((card) => (
          <Link href={card.href} key={card.label} className="panel metric">
            <span>{card.label}<span className="icon-tile"><Icon name={card.icon} /></span></span>
            <strong className="num">{card.value?.toLocaleString() ?? "—"}</strong>
            <small>{card.value === undefined && (card.icon !== "supplier" || connected !== false) ? (loading ? "Updating…" : "Unavailable") : card.hint}</small>
          </Link>
        ))}
      </div>

      <div className="overview-grid">
        <section className="panel workflow">
          <div className="panel-heading">
            <div><h2>Your sales workflow</h2><p>From supplier research to buyer conversations.</p></div>
            <Link className="text-link" href="/campaigns">View campaigns</Link>
          </div>
          <div className="workflow-steps">
            {steps.map((step) => (
              <Link href={step.href} key={step.label}>
                <strong className="num">{step.value?.toLocaleString() ?? "—"}</strong>
                <span>{step.label}</span>
                <small>{step.hint}</small>
              </Link>
            ))}
          </div>
        </section>
        <section className="panel work-queue">
          <div className="panel-heading">
            <div><h2>Action center</h2><p>Suggested next steps</p></div>
          </div>
          {actions.slice(0, 3).map((action) => (
            <Link className="queue-link" key={action.href} href={action.href}>
              <span className="icon-tile"><Icon name={action.icon} /></span>
              <span><strong>{action.label}</strong><small>{action.hint}</small></span>
              <Icon name="next" size={15} />
            </Link>
          ))}
          {!actions.length && (loading ? <SkeletonRows rows={2} /> : (
            <p className="panel-note">{issues.length ? "Some tasks are unavailable. Refresh to try again." : "You’re all caught up. New replies and research results will appear here."}</p>
          ))}
        </section>
        {campaigns.error && !campaigns.data ? (
          <section className="panel"><h2>Outreach performance</h2><p className="panel-note">Campaign data is unavailable.</p></section>
        ) : <Outcomes campaigns={campaigns.data} overview />}
        <section className="panel match-quality">
          <div className="panel-heading">
            <div><h2>Buyer priority</h2><p>{selected ? "Based on the selected search" : "Research results by priority"}</p></div>
          </div>
          {selected && (
            <select className="input select" aria-label="Choose research results" value={selected.id} onChange={(e) => setSearchId(e.target.value)}>
              {completed?.map((s) => (
                <option value={s.id} key={s.id}>{s.supplier.name} · {s.region} · {new Date(s.created_at).toLocaleDateString()}</option>
              ))}
            </select>
          )}
          {research.data ? <PriorityBreakdown search={research.data} /> :
            searches.loading || research.loading ? <SkeletonRows rows={2} /> :
            <p className="panel-note">{searches.error || research.error ? "Buyer priorities are unavailable." : "Complete a buyer search to see how many companies have high, medium or low priority."}</p>}
        </section>
      </div>
      {research.data && <PriorityBuyers search={research.data} />}
      <div className="overview-refresh">
        <span>{updated && `Last refreshed ${updated.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`}</span>
        <button type="button" className="btn btn-quiet" disabled={loading} onClick={refresh}><Icon name="refresh" size={15} />Refresh</button>
      </div>
    </div>
  );
}

const priorities = ["high", "medium", "low"];

function PriorityBreakdown({ search }: { search: Search }) {
  return (
    <div className="priority-breakdown">
      {priorities.map((priority) => {
        const count = search.results.filter((b) => b.priority === priority).length;
        return (
          <Link key={priority} href={`/buyers?search=${search.id}`}>
            <span>{priority} priority<strong className="num">{count}</strong></span>
            <progress value={count} max={search.results.length || 1} aria-label={`${priority} priority buyers`} />
          </Link>
        );
      })}
    </div>
  );
}

function PriorityBuyers({ search }: { search: Search }) {
  const buyers = search.results.slice().sort((a, b) => priorities.indexOf(a.priority) - priorities.indexOf(b.priority)).slice(0, 4);
  return (
    <section className="panel priority-buyers">
      <div className="panel-heading">
        <div><h2>Priority buyers</h2><p>{search.supplier.name} · {search.region}</p></div>
        <Link className="text-link" href={`/buyers?search=${search.id}`}>View all buyers</Link>
      </div>
      {!buyers.length && <p className="panel-note">No matches for this search. Try another region or adjust the instructions.</p>}
      {buyers.length > 0 && (
        <div className="priority-table">
          <div className="priority-columns"><span>Buyer company</span><span>Priority</span><span>Why it fits</span></div>
          {buyers.map((buyer, i) => (
            <Link className="priority-row" key={i} href={`/buyers?search=${search.id}#buyer-${search.results.indexOf(buyer)}`}>
              <span className="priority-company">
                <span className="initials">{initials(buyer.company)}</span>
                <span><strong>{buyer.company}</strong><small>{[buyer.city, buyer.region, buyer.country].filter(Boolean).join(", ")}</small></span>
              </span>
              <span className={`badge priority-${buyer.priority}`}>{buyer.priority}</span>
              <span className="priority-reason">{buyer.why}</span>
              <Icon name="next" size={16} />
            </Link>
          ))}
        </div>
      )}
    </section>
  );
}
