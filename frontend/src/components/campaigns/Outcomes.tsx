import Link from "next/link";

import { SkeletonRows } from "@/components/Skeleton";
import type { Campaign } from "@/lib/api";

export function Outcomes({ campaigns, overview = false }: { campaigns?: Campaign[]; overview?: boolean }) {
  const recent = campaigns?.filter((c) => c.counts.pushed > 0).slice(0, 6);
  const max = Math.max(1, ...(recent ?? []).map((c) => c.counts.pushed));
  const sum = (key: "pushed" | "replied" | "bookings") =>
    recent?.reduce((total, c) => total + c.counts[key], 0).toLocaleString();

  return (
    <section className="panel performance">
      <div className="panel-heading">
        <div>
          <h2>Outreach performance</h2>
          <p>{recent?.length ? `All-time totals · Latest ${recent.length} ${recent.length === 1 ? "campaign" : "campaigns"} with buyers in sequence` : "Buyers in sequence, replies and bookings"}</p>
        </div>
        {overview && <Link className="text-link" href="/reports">View reports</Link>}
      </div>
      {!recent ? <SkeletonRows rows={2} /> : recent.length === 0 ? (
        <p className="panel-note">Once buyers enter a campaign sequence, you can compare replies and bookings here.</p>
      ) : (
        <>
          <dl className="chart-stats num">
            <div><dt>In sequence</dt><dd>{sum("pushed")}</dd></div>
            <div><dt>Replied</dt><dd>{sum("replied")}</dd></div>
            <div><dt>Calls booked</dt><dd>{sum("bookings")}</dd></div>
          </dl>
          <div className="chart-legend"><span>In sequence</span><span>Replied</span></div>
          <div className="bar-chart">
            {recent.slice().reverse().map(({ id, name, counts }) => {
              const label = `${name} · ${counts.pushed} in sequence · ${counts.replied} replied`;
              return (
                <Link key={id} href={`/campaigns/${id}?tab=reports`} aria-label={label} title={label}>
                  <span className="bars">
                    <i style={{ height: `${counts.pushed / max * 100}%` }} />
                    <i style={{ height: `${counts.replied / max * 100}%` }} />
                  </span>
                  <span className="bar-label">{name}</span>
                </Link>
              );
            })}
          </div>
        </>
      )}
    </section>
  );
}
