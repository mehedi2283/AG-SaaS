"use client";

import Link from "next/link";
import { useState } from "react";

import { Icon } from "@/components/Icon";
import { SkeletonRows } from "@/components/Skeleton";
import type { BuyerOptions, Summary } from "@/components/buyers/FindBuyers";
import { useWorkspace } from "@/lib/workspace";
import { initials, useWorkspaceData } from "@/lib/workspace-data";

export default function SuppliersPage() {
  const { can } = useWorkspace();
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(24);
  const options = useWorkspaceData<BuyerOptions>("/v1/buyer-searches/options");
  const searches = useWorkspaceData<Summary[]>("/v1/buyer-searches");
  const suppliers = options.data?.suppliers.filter((s) => s.name.toLowerCase().includes(query.trim().toLowerCase()));
  const connected = options.data?.hubspot_connected;
  const loading = options.loading || searches.loading;

  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1 className="title">Suppliers</h1>
          <p className="lede">Choose a company from HubSpot to start research or revisit its latest search.</p>
        </div>
        <div className="page-actions">
          <button className="btn" type="button" disabled={loading} onClick={() => { options.refresh(); searches.refresh(); }}>
            <Icon name="refresh" />Refresh
          </button>
          {can("member") && connected && <Link className="btn btn-primary" href="/buyers"><Icon name="search" />Find buyers</Link>}
        </div>
      </header>
      {[options, searches].map((source, i) => source.error && (
        <p className="notice notice-error" key={i}>{source.error}{source.updated && ` Showing data from ${source.updated.toLocaleTimeString()}.`}</p>
      ))}
      {options.loading && !options.data && <SkeletonRows rows={4} />}
      {connected === false && (
        <section className="empty">
          <span className="icon-tile"><Icon name="plug" /></span>
          <h2>Connect your supplier list</h2>
          <p className="muted">Suppliers come from HubSpot. {can("admin") ? "Connect your account in Settings to see your companies here." : "Ask an admin to connect the workspace to HubSpot."}</p>
          {can("admin") && <Link className="btn btn-primary" href="/settings">Open settings<Icon name="arrow" /></Link>}
        </section>
      )}
      {connected && (
        <section className="panel supplier-directory">
          <div className="panel-heading">
            <div>
              <h2>Supplier directory</h2>
              <p>Manage suppliers in HubSpot, then refresh this list.</p>
            </div>
            <input className="input" type="search" placeholder="Search suppliers" aria-label="Search suppliers"
              value={query} onChange={(e) => { setQuery(e.target.value); setLimit(24); }} />
          </div>
          {suppliers?.length === 0 && <p className="panel-note">{query.trim() ? "No companies match this search." : "Add companies to a HubSpot company list with “Supplier” in the name, then refresh."}</p>}
          {suppliers?.slice(0, limit).map((supplier) => {
            const last = searches.data?.find((s) => s.supplier.id === supplier.id);
            return (
              <div className="supplier-row" key={supplier.id}>
                <span className="initials">{initials(supplier.name)}</span>
                <div>
                  <strong>{supplier.name}</strong>
                  {last ? (
                    <Link className="text-link" href={`/buyers?search=${last.id}`}>Latest search · {last.region}</Link>
                  ) : <small>{searches.data ? "No recent searches" : "HubSpot"}</small>}
                </div>
                {can("member") && <Link className="btn" href={`/buyers?supplier=${encodeURIComponent(supplier.id)}`}>
                  <Icon name="search" />Find buyers
                </Link>}
              </div>
            );
          })}
          {suppliers && suppliers.length > limit && (
            <button className="btn" type="button" onClick={() => setLimit(limit + 24)}>Show more suppliers</button>
          )}
        </section>
      )}
    </div>
  );
}
