"use client";

import { useEffect, useMemo, useState } from "react";

import { DAY_LABEL } from "@/components/campaigns/labels";
import { SenderForm } from "@/components/settings/Senders";
import { api, errorMessage, type BannerPosition, type Campaign, type Channel, type Day, type Sender } from "@/lib/api";
import { useWorkspace } from "@/lib/workspace";

const DAYS: Day[] = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
// The waits Gazi starts a new sequence with (backend default_steps); each step can be changed here.
const DEFAULT_DELAYS = [0, 3, 4, 5, 7, 5, 5, 5, 5, 5];

export type CampaignValues = {
  name: string;
  channel?: Channel;
  offer_summary: string | null;
  offer_details: string | null;
  attachment_url: string | null;
  banner_url: string | null;
  banner_position: BannerPosition;
  report_emails: string[];
  timezone: string;
  sending_days: Day[];
  send_from: string;
  send_to: string;
  daily_limit: number;
  sender_identity_id: string | null;
  sequence_count?: number;
  sequence_delays?: number[];
  stop_on_reply: boolean;
  open_tracking: boolean;
  link_tracking: boolean;
  owner_company: string | null;
  owner_name: string | null;
  client_email: string | null;
  calendly?: { booking_url: string; api_token: string } | null;
};

type Tab = "basics" | "schedule" | "sender";
const TAB_LABEL: Record<Tab, string> = {
  basics: "Basics",
  schedule: "Schedule",
  sender: "Sender profile",
};

function zones(): string[] {
  try {
    return (Intl as unknown as { supportedValuesOf(k: string): string[] }).supportedValuesOf("timeZone");
  } catch {
    return ["UTC"];
  }
}

export function CampaignForm({
  initial,
  gmail = initial?.gmail_email,
  campaignName,
  onNameChange,
  onBack,
  submitLabel,
  onSubmit,
}: {
  initial?: Campaign;
  gmail?: string | null;
  campaignName?: string;
  onNameChange?: (name: string) => void;
  onBack?: () => void;
  submitLabel: string;
  onSubmit: (values: CampaignValues) => Promise<void>;
}) {
  const { can } = useWorkspace();
  const editing = !!initial;
  const launched = !!initial && initial.launch_status !== "not_launched";
  const tabs: Tab[] = ["basics", "schedule", "sender"];
  const [tab, setTab] = useState<Tab>("basics");
  const [senders, setSenders] = useState<Sender[]>([]);
  const [addingSender, setAddingSender] = useState(false);
  const [editName, setEditName] = useState(initial?.name ?? "");
  const name = campaignName ?? editName;
  const setName = onNameChange ?? setEditName;
  const channel = initial?.channel ?? "email";
  const [ownerCompany, setOwnerCompany] = useState(initial?.owner_company ?? "");
  const [ownerName, setOwnerName] = useState(initial?.owner_name ?? "");
  const [clientEmail, setClientEmail] = useState(initial?.client_email ?? "");
  const [stopOnReply, setStopOnReply] = useState(initial?.stop_on_reply ?? true);
  const [openTracking, setOpenTracking] = useState(initial?.open_tracking ?? false);
  const [linkTracking, setLinkTracking] = useState(initial?.link_tracking ?? false);
  const [summary, setSummary] = useState(initial?.offer_summary ?? "");
  const [details, setDetails] = useState(initial?.offer_details ?? "");
  const [attachment, setAttachment] = useState(initial?.attachment_url ?? "");
  const [banner, setBanner] = useState(initial?.banner_url ?? "");
  const [bannerPosition, setBannerPosition] = useState<BannerPosition>(initial?.banner_position ?? "middle");
  const [reportEmails, setReportEmails] = useState((initial?.report_emails ?? []).join(", "));
  const [calendlyUrl, setCalendlyUrl] = useState("");
  const [calendlyToken, setCalendlyToken] = useState("");
  const [removeCalendly, setRemoveCalendly] = useState(false);
  const [timezone, setTimezone] = useState(
    initial?.timezone ?? (Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"),
  );
  const [days, setDays] = useState<Day[]>(initial?.sending_days ?? ["mon", "tue", "wed", "thu", "fri"]);
  const [from, setFrom] = useState((initial?.send_from ?? "09:00").slice(0, 5));
  const [to, setTo] = useState((initial?.send_to ?? "17:00").slice(0, 5));
  const [limit, setLimit] = useState(initial?.daily_limit ?? 50);
  const [sender, setSender] = useState<string>(initial?.sender_identity_id ?? "");
  const [delays, setDelays] = useState<number[]>(DEFAULT_DELAYS.slice(0, 5));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const allZones = useMemo(() => Array.from(new Set(["UTC", ...zones(), timezone])), [timezone]);

  async function loadSenders(pickNewest = false) {
    try {
      const list = await api<Sender[]>("/v1/sender-identities");
      setSenders(list);
      if (pickNewest && list.length) {
        const newest = [...list].sort((a, b) => b.updated_at.localeCompare(a.updated_at))[0];
        setSender(newest.id);
      }
    } catch {
      setSenders([]);
    }
  }
  useEffect(() => {
    if (editing) void loadSenders();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const calendlyTyped = Boolean(calendlyUrl.trim() || calendlyToken.trim());
  const problems: Partial<Record<Tab, string>> = {
    ...(name.trim() ? {} : { basics: "Give the campaign a name." }),
    ...(!launched && (!days.length || !from || !to || from >= to)
      ? { schedule: "Pick at least one day and a start time before the end time." }
      : !launched && (!Number.isInteger(limit) || limit < 1 || limit > 1000)
        ? { schedule: "Enter a daily limit between 1 and 1,000." }
        : {}),
    ...(calendlyTyped && !(calendlyUrl.trim() && calendlyToken.trim())
      ? { sender: "For this campaign's Calendly, fill in both the link and the token." }
      : {}),
  };
  const firstProblem = tabs.find((t) => problems[t]);

  async function submit() {
    if (firstProblem) {
      setTab(firstProblem);
      setError(problems[firstProblem] ?? null);
      return;
    }
    if (!editing && delays.slice(1).some((n) => !Number.isInteger(n) || n < 1 || n > 60)) {
      setError("Each follow-up needs a wait of 1 to 60 whole days.");
      return;
    }
    setBusy(true);
    setError(null);
    const values = {
      name: name.trim(),
      offer_summary: summary.trim() || null,
      offer_details: details.trim() || null,
      attachment_url: attachment.trim() || null,
      banner_url: banner.trim() || null,
      banner_position: bannerPosition,
      report_emails: reportEmails
        .split(/[,\s]+/)
        .map((e) => e.trim())
        .filter(Boolean),
      owner_company: ownerCompany.trim() || null,
      owner_name: ownerName.trim() || null,
      client_email: clientEmail.trim() || null,
      ...(calendlyTyped
        ? { calendly: { booking_url: calendlyUrl.trim(), api_token: calendlyToken.trim() } }
        : removeCalendly
          ? { calendly: null }
          : {}),
      ...(launched
        ? {}
        : {
            timezone,
            sending_days: days,
            send_from: from,
            send_to: to,
            daily_limit: limit,
            sender_identity_id: sender || null,
            stop_on_reply: stopOnReply,
            open_tracking: openTracking,
            link_tracking: linkTracking,
          }),
      ...(editing ? {} : { channel, sequence_count: delays.length, sequence_delays: delays }),
    } as CampaignValues;
    try {
      await onSubmit(values);
      if (editing) setBusy(false); // New campaigns navigate away. Prevent another click during the transition.
    } catch (e) {
      setError(errorMessage(e));
      setBusy(false);
    }
  }

  const index = tabs.indexOf(tab);
  const tile = (checked: boolean, onChange: (v: boolean) => void, title: string, desc: string, disabled = false) => (
    <label className="tile">
      <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      <span>
        <span className="row-name">{title}</span>
        <span className="row-desc">{desc}</span>
      </span>
    </label>
  );
  let day = 1;

  return (
    <div className="builder">
      {editing && <div className="builder-tabs" role="tablist" aria-label="Campaign builder">
        {tabs.map((t, i) => (
          <button
            key={t}
            type="button"
            role="tab"
            aria-selected={tab === t}
            className="builder-tab"
            onClick={() => setTab(t)}
          >
            <span className="builder-tab-n" aria-hidden="true">
              {i + 1}
            </span>
            {TAB_LABEL[t]}
            {problems[t] && <span className="builder-tab-flag" aria-label="needs attention" />}
          </button>
        ))}
      </div>}

      <div className="builder-panel" role={editing ? "tabpanel" : undefined} aria-label={editing ? TAB_LABEL[tab] : undefined}>
        {(!editing || tab === "basics") && (
          <>
            {editing && <h2 className="section-title">Basic configuration</h2>}
            <div className="field">
              <label htmlFor="c-name">Campaign name</label>
              <input id="c-name" className="input" maxLength={200} value={name} onChange={(e) => setName(e.target.value)} />
              {editing && <span className="hint">For you and your team, for example &quot;US spice importers, spring&quot;.</span>}
            </div>
            <OptionsPanel editing={editing}>
              <div className="section-stack">
                {gmail && <p className="notice">Sending from {gmail}. Follow-ups stop on reply. Open and link tracking are off.</p>}
                {!gmail && channel === "email" && (
                  <fieldset className="field">
                    <legend>Email options</legend>
                    <div className="tile-row">
                      {tile(stopOnReply, setStopOnReply, "Stop on reply", "No more follow-ups once a buyer answers.", launched)}
                      {tile(openTracking, setOpenTracking, "Open tracking", "Counts opens with a hidden image. Can hurt delivery.", launched)}
                      {tile(linkTracking, setLinkTracking, "Link tracking", "Counts clicks by rewriting links. Can hurt delivery.", launched)}
                    </div>
                  </fieldset>
                )}
                <h2 className="section-title" style={{ marginTop: 12 }}>
                  Campaign owner
                </h2>
                <div className="field-row">
                  <div className="field">
                    <label htmlFor="c-owner-company">Company</label>
                    <input id="c-owner-company" className="input" maxLength={200} placeholder="Foodea" value={ownerCompany} onChange={(e) => setOwnerCompany(e.target.value)} />
                  </div>
                  <div className="field">
                    <label htmlFor="c-owner-name">Created by</label>
                    <input id="c-owner-name" className="input" maxLength={200} placeholder="Your name" value={ownerName} onChange={(e) => setOwnerName(e.target.value)} />
                  </div>
                </div>
                <div className="field">
                  <label htmlFor="c-client-email">Client email</label>
                  <input id="c-client-email" className="input" type="email" placeholder="client@company.com" value={clientEmail} onChange={(e) => setClientEmail(e.target.value)} />
                  <span className="hint">Who this campaign is for. Kept with the campaign for your team.</span>
                </div>
              </div>
            </OptionsPanel>
          </>
        )}

        {(!editing || tab === "schedule") && (
          <>
            <h2 className="section-title">Sending schedule</h2>
            {launched && (
              <p className="notice notice-plain">
                This campaign is launched, so its schedule lives in {gmail ? "GaziAI" : initial?.channel === "email" ? "Instantly" : "HeyReach"} now.
              </p>
            )}
            <div className="field">
              <label htmlFor="c-tz">Time zone</label>
              <select id="c-tz" className="input select" value={timezone} disabled={launched} onChange={(e) => setTimezone(e.target.value)}>
                {allZones.map((z) => (
                  <option key={z} value={z}>
                    {z}
                  </option>
                ))}
              </select>
            </div>
            <div className="field-row">
              <div className="field">
                <label htmlFor="c-from">From</label>
                <input id="c-from" type="time" className="input" value={from} disabled={launched} onChange={(e) => setFrom(e.target.value)} />
              </div>
              <div className="field">
                <label htmlFor="c-to">Until</label>
                <input id="c-to" type="time" className="input" value={to} disabled={launched} onChange={(e) => setTo(e.target.value)} />
              </div>
              <div className="field">
                <label htmlFor="c-limit">New buyers a day</label>
                <input id="c-limit" type="number" className="input" min={1} max={1000} value={limit} disabled={launched} onChange={(e) => setLimit(Number(e.target.value))} />
              </div>
            </div>
            <fieldset className="field">
              <legend>Sending days</legend>
              <div className="day-tiles">
                {DAYS.map((d) => (
                  <label key={d} className="day-tile">
                    <input
                      type="checkbox"
                      checked={days.includes(d)}
                      disabled={launched}
                      onChange={(e) => setDays(e.target.checked ? DAYS.filter((x) => x === d || days.includes(x)) : days.filter((x) => x !== d))}
                    />
                    <span>{DAY_LABEL[d]}</span>
                  </label>
                ))}
              </div>
            </fieldset>
          </>
        )}

        {tab === "sender" && (
          <>
            <h2 className="section-title">Sender profile</h2>
            <div className="field">
              <label htmlFor="c-sender">Send as</label>
              <div className="inline-form">
                <select id="c-sender" className="input select" value={sender} disabled={launched || !!gmail} onChange={(e) => setSender(e.target.value)}>
                  <option value="">Choose a sender…</option>
                  {senders.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.display_name}
                      {s.company ? `, ${s.company}` : ""}
                      {s.instantly_eaccount ? ` (${s.instantly_eaccount})` : ""}
                    </option>
                  ))}
                </select>
                {!launched && can("admin") && !addingSender && (
                  <button type="button" className="btn" onClick={() => setAddingSender(true)}>
                    New sender
                  </button>
                )}
              </div>
              <span className="hint">The name, company, signature and mailbox the emails go out with.</span>
            </div>
            {addingSender && (
              <SenderForm
                onDone={async () => {
                  setAddingSender(false);
                  await loadSenders(true);
                }}
              />
            )}
            <div className="field">
              <label htmlFor="c-summary">Company summary: what you sell</label>
              <textarea id="c-summary" className="input textarea" rows={4} maxLength={4000} value={summary} onChange={(e) => setSummary(e.target.value)} />
              <span className="hint">The offer, what makes it different, and anything Gazi must never say.</span>
            </div>
            <div className="field">
              <label htmlFor="c-details">Details and proof</label>
              <textarea id="c-details" className="input textarea" rows={5} maxLength={12000} value={details} onChange={(e) => setDetails(e.target.value)} />
              <span className="hint">Who you sell to, results, minimum order, certifications. Gazi only uses facts written here.</span>
            </div>
            {can("admin") && (
              <fieldset className="field">
                <legend>Calendly for this campaign (optional)</legend>
                {initial?.calendly_last4 && !removeCalendly && (
                  <p className="row-desc">
                    Saved (token ending {initial.calendly_last4}). Type a new link and token to replace it, or{" "}
                    <button type="button" className="link-button" onClick={() => setRemoveCalendly(true)}>
                      use the workspace Calendly instead
                    </button>
                    .
                  </p>
                )}
                <div className="field-row">
                  <div className="field">
                    <label htmlFor="c-cal-url">Booking link</label>
                    <input id="c-cal-url" className="input" type="url" placeholder="https://calendly.com/you/intro" value={calendlyUrl} onChange={(e) => setCalendlyUrl(e.target.value)} />
                  </div>
                  <div className="field">
                    <label htmlFor="c-cal-token">API token</label>
                    <input id="c-cal-token" className="input" type="password" autoComplete="off" value={calendlyToken} onChange={(e) => setCalendlyToken(e.target.value)} />
                  </div>
                </div>
                <span className="hint">
                  Replaces the workspace Calendly for this campaign: interested buyers get this link. Stored encrypted.
                </span>
              </fieldset>
            )}
            <div className="field">
              <label htmlFor="c-attachment">Link for interested buyers (optional)</label>
              <input id="c-attachment" className="input" type="url" placeholder="https://" value={attachment} onChange={(e) => setAttachment(e.target.value)} />
              <span className="hint">A catalogue or price list. Gazi adds it only to replies for buyers who are interested or ask a question.</span>
            </div>
            <div className="field-row">
              <div className="field" style={{ flex: 2 }}>
                <label htmlFor="c-banner">Banner image link (optional)</label>
                <input id="c-banner" className="input" type="url" placeholder="https://" value={banner} onChange={(e) => setBanner(e.target.value)} />
              </div>
              {banner.trim() && (
                <div className="field">
                  <label htmlFor="c-banner-pos">Banner position</label>
                  <select id="c-banner-pos" className="input select" value={bannerPosition} onChange={(e) => setBannerPosition(e.target.value as BannerPosition)}>
                    <option value="middle">After the first paragraph</option>
                    <option value="top">At the top</option>
                    <option value="bottom">Above the signature</option>
                  </select>
                </div>
              )}
            </div>
            <div className="field">
              <label htmlFor="c-reports">Weekly report goes to</label>
              <input id="c-reports" className="input" placeholder="you@company.com, colleague@company.com" value={reportEmails} onChange={(e) => setReportEmails(e.target.value)} />
            </div>
          </>
        )}

        {!editing && (
          <section className="delivery-sequence" aria-label="Email sequence">
            <div className="builder-head">
              <h2 className="section-title">Follow-ups</h2>
              {delays.length < 10 && (
                <button type="button" className="btn" onClick={() => setDelays([...delays, DEFAULT_DELAYS[delays.length]])}>
                  Add follow-up
                </button>
              )}
            </div>
            <ol>
              {delays.map((delay, i) => {
                day += delay;
                return (
                  <li key={i}>
                    <span className="num">Day {day}</span>
                    <span>{i === 0 ? "First email" : `Follow-up ${i}`}</span>
                    {i > 0 && (
                      <label>
                        Wait
                        <input
                          aria-label={`Days before follow-up ${i}`}
                          type="number"
                          min={1}
                          max={60}
                          className="input"
                          value={delay || ""}
                          onChange={(e) => setDelays(delays.map((v, j) => j === i ? Number(e.target.value) : v))}
                        />
                        {delay === 1 ? "day" : "days"}
                      </label>
                    )}
                    {i > 0 && i === delays.length - 1 && (
                      <button type="button" className="btn btn-quiet" onClick={() => setDelays(delays.slice(0, -1))}>
                        Remove
                      </button>
                    )}
                  </li>
                );
              })}
            </ol>
            <p className="small muted">Days are estimates. Emails only go out during your sending schedule.</p>
          </section>
        )}
      </div>

      {error && (
        <p className="notice notice-error" role="alert">
          {error}
        </p>
      )}
      <div className="builder-foot">
        {editing ? (
          <div className="inline-form">
            {index > 0 && (
              <button type="button" className="btn btn-quiet" onClick={() => setTab(tabs[index - 1])}>
                Back
              </button>
            )}
            {index < tabs.length - 1 && (
              <button type="button" className="btn" onClick={() => setTab(tabs[index + 1])}>
                Next: {TAB_LABEL[tabs[index + 1]]}
              </button>
            )}
          </div>
        ) : (
          <>
            {onBack && <button type="button" className="btn btn-quiet" disabled={busy} onClick={onBack}>Back</button>}
            <p className="small muted">Nothing sends until you launch.</p>
          </>
        )}
        <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void submit()}>
          {busy ? "Saving…" : submitLabel}
        </button>
      </div>
    </div>
  );
}

function OptionsPanel({ editing, children }: { editing: boolean; children: React.ReactNode }) {
  if (editing) return children;
  return (
    <details className="delivery-extras">
      <summary>Tracking and campaign owner</summary>
      {children}
    </details>
  );
}
