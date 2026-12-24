"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Suspense } from "react";

import { Icon } from "@/components/Icon";
import { SkeletonRows } from "@/components/Skeleton";
import { LeadsTable } from "@/components/leads/LeadsTable";
import type { Campaign } from "@/lib/api";
import { useWorkspaceData } from "@/lib/workspace-data";
import { useWorkspace } from "@/lib/workspace";

export default function LeadsPage() {
  const { can } = useWorkspace();
  const { data: campaigns, error, refresh } = useWorkspaceData<Campaign[]>("/v1/campaigns");
  const pending = campaigns?.filter((c) => c.counts.pending_duplicates > 0) ?? [];

  return (
    <div className="page page-wide">
      <header className="page-head">
        <div>
          <h1 className="title">Buyer database</h1>
          <p className="lede">Search contacts across campaigns and check who can receive outreach.</p>
        </div>
        <Link href="/buyers" className="btn btn-primary"><Icon name="search" />{can("member") ? "Find buyers" : "View searches"}</Link>
      </header>

      {error && <p className="notice notice-error">{error} <button className="link-button" onClick={refresh}>Try again</button></p>}
      {!campaigns && !error && <SkeletonRows rows={3} />}

      {campaigns && campaigns.length === 0 && (
        <section className="empty">
          <span className="icon-tile"><Icon name="buyers" size={22} /></span>
          <h2>No campaign contacts yet</h2>
          {can("admin") ? (
            <>
              <p className="muted">Create a campaign to import your first buyers.</p>
              <Link href="/campaigns/new" className="btn btn-primary">New campaign</Link>
            </>
          ) : (
            <p className="muted">Ask an owner or admin to create the first campaign.</p>
          )}
        </section>
      )}

      {pending.length > 0 && (
        <p className="notice notice-plain" style={{ marginBottom: 24 }}>
          Duplicates are waiting for review in{" "}
          {pending.map((c, i) => (
            <span key={c.id}>
              {i > 0 && ", "}
              <Link href={`/campaigns/${c.id}`}>{c.name}</Link> ({c.counts.pending_duplicates})
            </span>
          ))}
          .
        </p>
      )}

      {campaigns && campaigns.length > 0 && (
        <div className="panel">
          <Suspense fallback={<SkeletonRows />}><Directory campaigns={campaigns} /></Suspense>
        </div>
      )}
    </div>
  );
}

function Directory({ campaigns }: { campaigns: Campaign[] }) {
  const query = useSearchParams().get("q")?.slice(0, 200) ?? "";
  return <LeadsTable campaigns={campaigns} key={query} initialQuery={query} />;
}
