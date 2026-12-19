"use client";

import { useEffect, useMemo, useState } from "react";

import { DAY_LABEL } from "@/components/campaigns/labels";
import { SIZES, list } from "@/components/leads/ApolloSearch";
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
  stop_on_reply: boolean;
  open_tracking: boolean;
  link_tracking: boolean;
  owner_company: string | null;
  owner_name: string | null;
  client_email: string | null;
  calendly?: { booking_url: string; api_token: string } | null;
};

/** What happens right after a new campaign is created: its step timings and where its buyers come from. */
export type NewCampaignExtras = {
  delays: number[];
  leads:
    | { kind: "apollo"; body: Record<string, unknown> }
    | { kind: "csv"; file: File }
    | null;
};

type Tab = "basics" | "schedule" | "sender" | "sequence" | "leads";
const TAB_LABEL: Record<Tab, string> = {
  basics: "Basics",
  schedule: "Schedule",
  sender: "Sender profile",
  sequence: "Sequence",
  leads: "Leads",
};

function zones(): string[] {
  try {
    return (Intl as unknown as { supportedValuesOf(k: string): string[] }).supportedValuesOf("timeZone");
  } catch {
    return ["UTC"];
  }
}

/** Campaign builder, in tabs like the original Gazi app. New campaigns also set their sequence timing and leads
 * here; an existing campaign edits those in its own Sequence and Leads tabs. After launch the schedule, sender
 * and tracking are fixed (they live in Instantly/HeyReach). */
export function CampaignForm({
  initial,
  submitLabel,
  onSubmit,
  fromAnswers = false,
}: {
  initial?: Campaign;
  submitLabel: string;
  onSubmit: (values: CampaignValues, extras: NewCampaignExtras) => Promise<void>;
  /** The campaign comes from the client-page answers, which already chose the sender, offer, example and buyers. */
  fromAnswers?: boolean;
}) {
  const { can } = useWorkspace();
  const editing = !!initial;
  const launched = !!initial && initial.launch_status !== "not_launched";
  const tabs: Tab[] = editing
    ? ["basics", "schedule", "sender"]
    : fromAnswers
      ? ["basics", "schedule", "sequence"]
      : ["basics", "schedule", "sender", "sequence", "leads"];
  const [tab, setTab] = useState<Tab>("basics");
  const [senders, setSenders] = useState<Sender[]>([]);
  const [addingSender, setAddingSender] = useState(false);
  const [name, setName] = useState(initial?.name ?? "");
  const [channel, setChannel] = useState<Channel>(initial?.channel ?? "email");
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
  const [leadKind, setLeadKind] = useState<"apollo" | "csv" | "later">("later");
  const [csv, setCsv] = useState<File | null>(null);
  const [titles, setTitles] = useState("");
  const [locations, setLocations] = useState("");
  const [keywords, setKeywords] = useState("");
  const [sizes, setSizes] = useState<string[]>([]);
  const [maxPeople, setMaxPeople] = useState(25);
  const [minScore, setMinScore] = useState(6);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const allZones = useMemo(zones, []);

  async function loadSenders(pickNewest = false) {
    try {
      const list = await api<Sender[]>("/v1/sender-identities");
      setSenders(list);
      if (pickNewest && list.length) {
        const newest = [...list].sort((a, b) => b.updated_at.localeCompare(a.updated_at))[0];
        setSender(newest.id);
      } else if (!initial && !sender) setSender(list.find((s) => s.is_default)?.id ?? "");
    } catch {
      setSenders([]);
    }
  }
  useEffect(() => {
    void loadSenders();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const calendlyTyped = Boolean(calendlyUrl.trim() || calendlyToken.trim());
  const problems: Partial<Record<Tab, string>> = {
    ...(name.trim() ? {} : { basics: "Give the campaign a name." }),
    ...(days.length && from < to ? {} : { schedule: "Pick at least one day, and a start time before the end time." }),
    ...(calendlyTyped && !(calendlyUrl.trim() && calendlyToken.trim())
      ? { sender: "For this campaign's Calendly, fill in both the link and the token." }
      : {}),
    ...(leadKind === "csv" && !csv ? { leads: "Choose the CSV file, or pick Add later." } : {}),
    ...(leadKind === "apollo" && !titles.trim() && !locations.trim() && !keywords.trim()
      ? { leads: "Add job titles, places or a keyword for the Apollo search." }
      : {}),
  };
  const firstProblem = tabs.find((t) => problems[t]);

  async function submit() {
    if (firstProblem) {
      setTab(firstProblem);
      setError(problems[firstProblem] ?? null);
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
      ...(editing ? {} : { channel, sequence_count: delays.length }),
    } as CampaignValues;
    const leads: NewCampaignExtras["leads"] =
      leadKind === "csv" && csv
        ? { kind: "csv", file: csv }
        : leadKind === "apollo"
          ? {
              kind: "apollo",
              body: {
                titles: list(titles),
                locations: list(locations),
                keywords: keywords.trim() || null,
                employee_ranges: sizes,
                max_people: maxPeople,
                min_score: minScore,
              },
            }
          : null;
    try {
      await onSubmit(values, { delays, leads });
    } catch (e) {
      setError(errorMessage(e));
    } finally {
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
      <div className="builder-tabs" role="tablist" aria-label="Campaign builder">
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
      </div>

      <div className="builder-panel" role="tabpanel" aria-label={TAB_LABEL[tab]}>
        {tab === "basics" && (
          <>
            <h2 className="section-title">Basic configuration</h2>
            <div className="field">
              <label htmlFor="c-name">Campaign name</label>
              <input id="c-name" className="input" maxLength={200} value={name} onChange={(e) => setName(e.target.value)} />
              <span className="hint">For you and your team, for example &quot;US spice importers, spring&quot;.</span>
            </div>
            {!editing && !fromAnswers && (
              <fieldset className="field">
                <legend>Channel</legend>
                <div className="choice-row">
                  {(["email", "linkedin"] as Channel[]).map((c) => (
                    <label key={c} className="choice">
                      <input type="radio" name="channel" checked={channel === c} onChange={() => setChannel(c)} />
                      <span>
                        <span className="row-name">{c === "email" ? "Email" : "LinkedIn"}</span>
                        <span className="row-desc">{c === "email" ? "Sent through Instantly" : "Sent through HeyReach"}</span>
                      </span>
                    </label>
                  ))}
                </div>
              </fieldset>
            )}
            {(editing ? initial?.channel : channel) === "email" && (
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
          </>
        )}

        {tab === "schedule" && (
          <>
            <h2 className="section-title">Sending schedule</h2>
            {launched && (
              <p className="notice notice-plain">
                This campaign is launched, so its schedule lives in {initial?.channel === "email" ? "Instantly" : "HeyReach"} now.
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
                <select id="c-sender" className="input select" value={sender} disabled={launched} onChange={(e) => setSender(e.target.value)}>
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

        {tab === "sequence" && (
          <>
            <div className="builder-head">
              <h2 className="section-title">Sequence setup</h2>
              {delays.length < 10 && (
                <button type="button" className="btn" onClick={() => setDelays([...delays, DEFAULT_DELAYS[delays.length] ?? 5])}>
                  Add step
                </button>
              )}
            </div>
            <ol className="step-cards">
              {delays.map((d, i) => (
                <li key={i} className="step-card">
                  <span className="step-n">{i + 1}</span>
                  <div className="field">
                    <span className="row-name">Step {i + 1}</span>
                    <span className="row-desc">Subject and body written by Gazi for each buyer.</span>
                  </div>
                  <div className="field" style={{ maxWidth: 130 }}>
                    <label htmlFor={`delay-${i}`}>Wait (days)</label>
                    <input
                      id={`delay-${i}`}
                      type="number"
                      className="input"
                      min={i === 0 ? 0 : 1}
                      max={60}
                      value={d}
                      disabled={i === 0}
                      onChange={(e) => setDelays(delays.map((x, j) => (j === i ? Math.max(1, Math.min(60, Number(e.target.value))) : x)))}
                    />
                  </div>
                  {i > 0 && i === delays.length - 1 && (
                    <button type="button" className="btn btn-quiet btn-danger" onClick={() => setDelays(delays.slice(0, -1))}>
                      Remove
                    </button>
                  )}
                </li>
              ))}
            </ol>
            <h3 className="row-name">Launch preview</h3>
            <table className="table">
              <thead>
                <tr>
                  <th>Step</th>
                  <th>Goes out</th>
                  <th>Wait</th>
                </tr>
              </thead>
              <tbody>
                {delays.map((d, i) => {
                  day += i === 0 ? 0 : d;
                  return (
                    <tr key={i}>
                      <td>Step {i + 1}</td>
                      <td className="num">Day {day}</td>
                      <td className="num">{i === 0 ? "Straight away" : `${d} days after step ${i}`}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            <p className="hint">What each step says (its angle) can be changed after the campaign is created, in its Sequence tab.</p>
          </>
        )}

        {tab === "leads" && (
          <>
            <h2 className="section-title">Leads</h2>
            <div className="choice-row">
              {(
                [
                  ["apollo", "Find buyers in Apollo", "Search by job title, place and company size."],
                  ["csv", "Import a CSV", "An Apollo export or any list with emails."],
                  ["later", "Add later", "Create the campaign first."],
                ] as const
              ).map(([k, title, desc]) => (
                <label key={k} className="choice">
                  <input type="radio" name="leads" checked={leadKind === k} onChange={() => setLeadKind(k)} />
                  <span>
                    <span className="row-name">{title}</span>
                    <span className="row-desc">{desc}</span>
                  </span>
                </label>
              ))}
            </div>
            {leadKind === "csv" && (
              <div className="field">
                <label htmlFor="c-csv">CSV file</label>
                <input id="c-csv" type="file" accept=".csv,text/csv" onChange={(e) => setCsv(e.target.files?.[0] ?? null)} />
                <span className="hint">Up to 50 MB. Duplicates are held for you to review; the rest are imported.</span>
              </div>
            )}
            {leadKind === "apollo" && (
              <>
                <div className="field-row">
                  <div className="field">
                    <label htmlFor="c-ap-titles">Job titles</label>
                    <input id="c-ap-titles" className="input" placeholder="Head of Buying, Category Manager" value={titles} onChange={(e) => setTitles(e.target.value)} />
                  </div>
                  <div className="field">
                    <label htmlFor="c-ap-locations">Where they are</label>
                    <input id="c-ap-locations" className="input" placeholder="United States, Canada" value={locations} onChange={(e) => setLocations(e.target.value)} />
                  </div>
                </div>
                <div className="field">
                  <label htmlFor="c-ap-keywords">Company keyword (optional)</label>
                  <input id="c-ap-keywords" className="input" placeholder="spices" value={keywords} onChange={(e) => setKeywords(e.target.value)} />
                </div>
                <fieldset className="field">
                  <legend>Company size</legend>
                  <div className="day-row">
                    {SIZES.map((s) => (
                      <label key={s.value} className="day">
                        <input
                          type="checkbox"
                          checked={sizes.includes(s.value)}
                          onChange={(e) => setSizes(e.target.checked ? [...sizes, s.value] : sizes.filter((x) => x !== s.value))}
                        />
                        <span>{s.label}</span>
                      </label>
                    ))}
                  </div>
                </fieldset>
                <div className="field-row">
                  <div className="field">
                    <label htmlFor="c-ap-max">How many people</label>
                    <select id="c-ap-max" className="input select" value={maxPeople} onChange={(e) => setMaxPeople(Number(e.target.value))}>
                      {[10, 25, 50, 100].map((n) => (
                        <option key={n} value={n}>
                          Up to {n}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="field">
                    <label htmlFor="c-ap-score">Keep buyers scoring at least</label>
                    <select id="c-ap-score" className="input select" value={minScore} onChange={(e) => setMinScore(Number(e.target.value))}>
                      {[0, 4, 5, 6, 7, 8].map((n) => (
                        <option key={n} value={n}>
                          {n === 0 ? "Keep everyone" : `${n} out of 10`}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
                <p className="hint">Uses your Apollo credits. The search starts as soon as the campaign is created.</p>
              </>
            )}
          </>
        )}
      </div>

      {error && (
        <p className="notice notice-error" role="alert">
          {error}
        </p>
      )}
      <div className="builder-foot">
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
        <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void submit()}>
          {busy ? "Saving…" : submitLabel}
        </button>
      </div>
    </div>
  );
}
