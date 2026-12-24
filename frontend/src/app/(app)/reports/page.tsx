"use client";

import Link from "next/link";

import { Icon } from "@/components/Icon";
import { Outcomes } from "@/components/campaigns/Outcomes";
import { CHANNEL_LABEL, campaignState } from "@/components/campaigns/labels";
import type { Campaign } from "@/lib/api";
import { useWorkspaceData } from "@/lib/workspace-data";

export default function ReportsPage() {
  const { data, error, refresh } = useWorkspaceData<Campaign[]>("/v1/campaigns");

  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1 className="title">Reports</h1>
          <p className="lede">Compare campaign outcomes and open a campaign for its weekly reports.</p>
        </div>
        <Link className="btn" href="/campaigns"><Icon name="campaign" />Campaigns</Link>
      </header>
      {error && <p className="notice notice-error">{error} <button className="link-button" onClick={refresh}>Try again</button></p>}
      {(data || !error) && <Outcomes campaigns={data} />}
      {data && (
        <section className="panel report-index">
          <div className="panel-heading">
            <div>
              <h2>Campaign reports</h2>
              <p>All-time totals by campaign. Weekly reports are prepared on Saturdays.</p>
            </div>
          </div>
          {data.length === 0 && <p className="panel-note">Your campaigns will appear here as you create them.</p>}
          {data.map((campaign) => (
            <Link className="report-row" key={campaign.id} href={`/campaigns/${campaign.id}?tab=reports`}>
              <span>
                <strong>{campaign.name}</strong>
                <small>{CHANNEL_LABEL[campaign.channel]} · {campaignState(campaign)}</small>
              </span>
              <span><strong>{campaign.counts.pushed}</strong><small>In sequence</small></span>
              <span><strong>{campaign.counts.replied}</strong><small>Replied</small></span>
              <span><strong>{campaign.counts.bookings}</strong><small>Calls booked</small></span>
              <Icon name="next" />
            </Link>
          ))}
        </section>
      )}
    </div>
  );
}
