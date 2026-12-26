"use client";

import Link from "next/link";

import { Icon } from "@/components/Icon";
import { CHANNEL_LABEL, campaignState } from "@/components/campaigns/labels";
import type { Campaign } from "@/lib/api";
import { useWorkspaceData } from "@/lib/workspace-data";
import { useWorkspace } from "@/lib/workspace";
import { SkeletonRows } from "@/components/Skeleton";

export default function CampaignsPage() {
  const { can } = useWorkspace();
  const { data: campaigns, error, refresh } = useWorkspaceData<Campaign[]>("/v1/campaigns");

  return (
    <div className="page page-wide">
      <header className="page-head">
        <div>
          <h1 className="title">Campaigns</h1>
          <p className="lede">Manage email and LinkedIn outreach, track replies and review bookings.</p>
        </div>
        {can("admin") && (
          <Link href="/campaigns/new" className="btn btn-primary">
            <Icon name="plus" />New campaign
          </Link>
        )}
      </header>

      {error && <p className="notice notice-error">{error} <button className="link-button" onClick={refresh}>Try again</button></p>}
      {campaigns && campaigns.length === 0 && (
        <section className="empty">
          <span className="icon-tile"><Icon name="campaign" size={22} /></span>
          <h2>No campaigns yet</h2>
          <p className="muted">
            {can("admin") ? "Choose a supplier, buyers and recipients, then review your email and set the schedule." :
              "Ask an owner or admin to set up the first campaign."}
          </p>
          {can("admin") && <Link href="/campaigns/new" className="btn btn-primary">Create your first campaign</Link>}
        </section>
      )}
      {campaigns && campaigns.length > 0 && (
        <div className="panel record-panel">
          <table className="table record-table campaign-table">
            <thead>
              <tr>
                <th>Campaign</th>
                <th>Channel</th>
                <th className="right">Buyers</th>
                <th className="right">Replies</th>
                <th className="right">Calls booked</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {campaigns.map((c) => (
                <tr key={c.id}>
                  <td>
                    <Link href={`/campaigns/${c.id}`} className="cell-link row-name">
                      {c.name}
                    </Link>
                    {c.counts.pending_duplicates > 0 && (
                      <span className="row-desc">{c.counts.pending_duplicates} duplicates to review</span>
                    )}
                  </td>
                  <td data-label="Channel">{CHANNEL_LABEL[c.channel]}</td>
                  <td data-label="Buyers" className="right num">{c.counts.leads}</td>
                  <td data-label="Replies" className="right num">{c.counts.replied}</td>
                  <td data-label="Calls booked" className="right num">{c.counts.bookings}</td>
                  <td data-label="Status">
                    <span className={`badge badge-${c.launch_status === "failed" ? "failed" : campaignState(c).toLowerCase()}`}>
                      {campaignState(c)}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {!campaigns && !error && <SkeletonRows rows={4} />}
    </div>
  );
}
