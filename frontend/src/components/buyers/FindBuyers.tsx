"use client";

import { createContext, useCallback, useContext, useEffect, useState, type FormEvent } from "react";

import { errorMessage } from "@/lib/api";

/** How the component reaches the API: signed in (/v1/buyer-searches) or through a client link (/public/brief/...). */
export type BuyersClient = {
  get<T>(path: string): Promise<T>;
  post<T>(path: string, body?: unknown): Promise<T>;
  upload<T>(path: string, file: File): Promise<T>;
  del(path: string): Promise<void>;
};
type Env = { client: BuyersClient; notify: (message: string, tone?: "done" | "error") => void; canEdit: boolean };
const EnvContext = createContext<Env | null>(null);
const useEnv = () => useContext(EnvContext) as Env;

type Choice = { id: string; name: string };
export type BuyerOptions = { hubspot_connected: boolean; suppliers: Choice[]; models: string[]; default_model: string };
type Options = BuyerOptions;
type Buyer = {
  company: string;
  city: string;
  region: string;
  country: string;
  website: string;
  why: string;
  offer_first: string;
  priority: "high" | "medium" | "low";
  contact: string;
  sources: string[];
};
type Summary = {
  id: string;
  supplier: Choice;
  region: string;
  status: "draft" | "queued" | "researching" | "done" | "failed" | "cancelled";
  buyers: number;
  error_code: string | null;
  created_at: string;
};
type Search = Summary & {
  instructions: string;
  max_results: number;
  model: string;
  summary: string | null;
  results: Buyer[];
  files: { id: string; name: string }[];
  hubspot_list_id: string | null;
};

const STATUS: Record<Summary["status"], string> = {
  draft: "Not started",
  queued: "Waiting to start",
  researching: "Researching…",
  done: "Done",
  failed: "Failed",
  cancelled: "Stopped",
};
const MAX_FILES = 5;
const MB = 1024 * 1024;
const MAX_FILE_MB = 25;
const MAX_AI_MB = 30;
const running = (s: Summary) => s.status === "queued" || s.status === "researching";

// Find buyers: the app page (/buyers) and the client page (/brief/<token>) both use this.
export function FindBuyers({ options, ...env }: Env & { options: Options | null }) {
  return (
    <EnvContext.Provider value={env}>
      <Searches options={options} />
    </EnvContext.Provider>
  );
}

function Searches({ options }: { options: Options | null }) {
  const { client, notify, canEdit } = useEnv();
  const [searches, setSearches] = useState<Summary[] | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setSearches(await client.get<Summary[]>(""));
    } catch (e) {
      setError(errorMessage(e));
    }
  }, [client]);

  useEffect(() => {
    void load();
  }, [load]);

  // Research runs in the background for several minutes; refresh while anything is running.
  const anyRunning = searches?.some(running) ?? false;
  useEffect(() => {
    if (!anyRunning) return;
    const timer = window.setInterval(() => void load(), 10000);
    return () => window.clearInterval(timer);
  }, [anyRunning, load]);

  return (
    <div>
      {error && <p className="notice notice-error">{error}</p>}

      {options && !options.hubspot_connected && (
        <p className="notice notice-plain">Connect HubSpot in Settings first: suppliers come from your HubSpot lists.</p>
      )}
      {options?.hubspot_connected && canEdit && (
        <NewSearch
          options={options}
          onStarted={async (id) => {
            notify("Research started. You can leave this page; results appear here when they're ready.");
            await load();
            setOpenId(id);
          }}
        />
      )}

      <section className="section">
        <div className="section-head">
          <h2 className="section-title">Searches</h2>
        </div>
        {searches?.length === 0 && <p className="muted small">No searches yet.</p>}
        {searches && searches.length > 0 && (
          <table className="table">
            <thead>
              <tr>
                <th>Supplier</th>
                <th>Region</th>
                <th>Status</th>
                <th className="right">Buyers</th>
                <th>Started</th>
                <th aria-label="Actions" />
              </tr>
            </thead>
            <tbody>
              {searches.map((s) => (
                <SearchRow
                  key={s.id}
                  summary={s}
                  open={openId === s.id}
                  onToggle={() => setOpenId(openId === s.id ? null : s.id)}
                  onChanged={load}
                />
              ))}
            </tbody>
          </table>
        )}
      </section>
    </div>
  );
}

function NewSearch({ options, onStarted }: { options: Options; onStarted: (id: string) => Promise<void> }) {
  const { client } = useEnv();
  const [supplier, setSupplier] = useState("");
  const [region, setRegion] = useState("");
  const [maxResults, setMaxResults] = useState(30);
  const [model, setModel] = useState("");
  const [instructions, setInstructions] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [fileError, setFileError] = useState<string | null>(null);

  // Adds picked files to the list (picking again doesn't replace earlier picks), within the limits.
  function addFiles(picked: FileList | null) {
    setFileError(null);
    const next = [...files];
    for (const file of Array.from(picked ?? [])) {
      if (next.length >= MAX_FILES) {
        setFileError(`Up to ${MAX_FILES} catalogues.`);
        break;
      }
      if (file.size > MAX_FILE_MB * MB) {
        setFileError(`${file.name} is over ${MAX_FILE_MB} MB. Use a smaller (compressed) version.`);
        continue;
      }
      if (next.reduce((sum, f) => sum + f.size, 0) + file.size > MAX_AI_MB * MB) {
        setFileError(`All catalogues together must stay under ${MAX_AI_MB} MB, so the AI can read them at once.`);
        continue;
      }
      next.push(file);
    }
    setFiles(next);
  }
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function start(event: FormEvent) {
    event.preventDefault();
    const chosen = options.suppliers.find((s) => s.id === supplier);
    if (!chosen || !region.trim()) return setError("Choose a supplier and the region to search.");
    setBusy(true);
    setError(null);
    try {
      const search = await client.post<Search>("", {
        supplier: chosen,
        region: region.trim(),
        max_results: maxResults,
        instructions: instructions.trim(),
        model: model || options.default_model,
      });
      for (const file of files) {
        await client.upload(`/${search.id}/files?name=${encodeURIComponent(file.name)}`, file);
      }
      await client.post(`/${search.id}/start`);
      setRegion("");
      setInstructions("");
      setFiles([]);
      await onStarted(search.id);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="section">
      <div className="section-head">
        <h2 className="section-title">New search</h2>
      </div>
      <form className="form" onSubmit={start} noValidate style={{ marginTop: 0, maxWidth: 820 }}>
        <div className="field-row">
          <div className="field">
            <label htmlFor="f-supplier">Supplier</label>
            <select id="f-supplier" className="input select" value={supplier} onChange={(e) => setSupplier(e.target.value)}>
              <option value="">Choose</option>
              {options.suppliers.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </div>
          <div className="field" style={{ flex: 2 }}>
            <label htmlFor="f-region">Region</label>
            <input
              id="f-region"
              className="input"
              placeholder="e.g. Illinois and nearby Midwest"
              value={region}
              maxLength={200}
              onChange={(e) => setRegion(e.target.value)}
            />
          </div>
        </div>
        <div className="field-row">
          <div className="field">
            <label htmlFor="f-max">Up to how many buyers</label>
            <input
              id="f-max"
              className="input"
              type="number"
              min={5}
              max={50}
              value={maxResults}
              onChange={(e) => setMaxResults(Math.min(50, Math.max(5, Number(e.target.value) || 30)))}
            />
          </div>
          <div className="field">
            <label htmlFor="f-model">Model</label>
            <select
              id="f-model"
              className="input select"
              value={model || options.default_model}
              onChange={(e) => setModel(e.target.value)}
            >
              {options.models.map((m) => (
                <option key={m} value={m}>
                  {m}
                  {m === options.default_model ? " (default)" : ""}
                </option>
              ))}
            </select>
          </div>
        </div>
        <div className="field">
          <label htmlFor="f-files">Catalogues</label>
          {files.length > 0 && (
            <ul className="chips" aria-label="Chosen catalogues">
              {files.map((f, i) => (
                <li key={`${f.name}-${i}`} className="chip">
                  {f.name}
                  <button
                    type="button"
                    className="link-button"
                    aria-label={`Remove ${f.name}`}
                    onClick={() => setFiles(files.filter((_, j) => j !== i))}
                  >
                    ×
                  </button>
                </li>
              ))}
            </ul>
          )}
          <input
            id="f-files"
            type="file"
            accept="application/pdf,image/png,image/jpeg"
            multiple
            disabled={files.length >= MAX_FILES}
            onChange={(e) => {
              addFiles(e.target.files);
              e.target.value = "";
            }}
          />
          {fileError ? (
            <span className="hint" role="alert" style={{ color: "var(--danger)" }}>
              {fileError}
            </span>
          ) : (
            <span className="hint">
              PDF, PNG or JPEG: up to {MAX_FILES} files, {MAX_FILE_MB} MB each, {MAX_AI_MB} MB in all. Add more by
              choosing again.
            </span>
          )}
        </div>
        <div className="field">
          <label htmlFor="f-instructions">Extra instructions</label>
          <textarea
            id="f-instructions"
            className="input textarea"
            rows={3}
            placeholder="Optional. e.g. Focus on distributors and Indian grocery chains; skip restaurants."
            value={instructions}
            onChange={(e) => setInstructions(e.target.value)}
          />
        </div>
        {error && (
          <p className="notice notice-error" role="alert">
            {error}
          </p>
        )}
        <div>
          <button className="btn btn-primary" type="submit" disabled={busy || !supplier || !region.trim()}>
            {busy ? "Starting…" : "Start research"}
          </button>
          <p className="muted small" style={{ marginTop: 8 }}>
            Uses your AI allowance and web searches. Contacts come only from public sources: check them before
            outreach.
          </p>
        </div>
      </form>
    </section>
  );
}

function SearchRow({
  summary,
  open,
  onToggle,
  onChanged,
}: {
  summary: Summary;
  open: boolean;
  onToggle: () => void;
  onChanged: () => Promise<void>;
}) {
  const { client, notify, canEdit } = useEnv();
  const [busy, setBusy] = useState(false);

  async function act(event: React.MouseEvent, ask: string, run: () => Promise<unknown>, done: string) {
    event.stopPropagation(); // the row itself opens the search
    if (!window.confirm(ask)) return;
    setBusy(true);
    try {
      await run();
      notify(done);
      await onChanged();
    } catch (e) {
      notify(errorMessage(e), "error");
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <tr className={open ? "is-open" : undefined} onClick={onToggle} style={{ cursor: "pointer" }}>
        <td>
          <button type="button" className="link-button" aria-expanded={open}>
            {summary.supplier.name}
          </button>
        </td>
        <td>{summary.region}</td>
        <td className="nowrap">
          {STATUS[summary.status]}
          {summary.status === "failed" && summary.error_code ? (
            <span className="muted small"> ({summary.error_code})</span>
          ) : null}
        </td>
        <td className="right num">{summary.status === "done" ? summary.buyers : ""}</td>
        <td className="nowrap muted">{new Date(summary.created_at).toLocaleString()}</td>
        <td className="right nowrap">
          {canEdit && running(summary) && (
            <button
              type="button"
              className="btn btn-quiet"
              disabled={busy}
              onClick={(e) =>
                void act(
                  e,
                  "Stop this search? The research stops and isn't charged any further.",
                  () => client.post(`/${summary.id}/stop`),
                  "Search stopped",
                )
              }
            >
              Stop
            </button>
          )}
          {canEdit && (
            <button
              type="button"
              className="btn btn-quiet btn-danger"
              disabled={busy}
              onClick={(e) =>
                void act(
                  e,
                  running(summary)
                    ? "Delete this search? It's still running: it will be stopped and its results thrown away."
                    : "Delete this search and its results? Buyers already added to HubSpot stay there.",
                  () => client.del(`/${summary.id}`),
                  "Search deleted",
                )
              }
            >
              Delete
            </button>
          )}
        </td>
      </tr>
      {open && (
        <tr className="detail">
          <td colSpan={6}>
            <SearchDetail summary={summary} />
          </td>
        </tr>
      )}
    </>
  );
}

function SearchDetail({ summary }: { summary: Summary }) {
  const { client, notify, canEdit } = useEnv();
  const [search, setSearch] = useState<Search | null>(null);
  const [picked, setPicked] = useState<number[]>([]);
  const [listName, setListName] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    client
      .get<Search>(`/${summary.id}`)
      .then((s) => {
        setSearch(s);
        setPicked(s.results.map((_, i) => i));
        setListName(`${s.supplier.name} - ${s.region} Buyer Prospects`.slice(0, 200));
      })
      .catch((e) => notify(errorMessage(e), "error"));
  }, [client, summary.id, summary.status, notify]);

  if (!search) return <p className="muted small">Loading…</p>;
  if (running(search)) {
    return (
      <p className="muted small">
        Researching the web for buyers. This usually takes 5 to 15 minutes; this page updates by itself.
      </p>
    );
  }
  if (search.status === "cancelled") {
    return <p className="muted small">This search was stopped before it finished.</p>;
  }
  if (search.status === "failed") {
    return <p className="notice notice-error">The research didn&apos;t finish ({search.error_code}). Start a new search.</p>;
  }

  async function addToHubSpot() {
    if (!search) return;
    setBusy(true);
    try {
      const r = await client.post<{ list_id: string; created: number; existing: number }>(`/${search.id}/hubspot`, {
        indexes: picked,
        list_name: listName.trim(),
      });
      notify(`Added to HubSpot: ${r.created} new, ${r.existing} already there, in the list “${listName.trim()}”.`);
      setSearch({ ...search, hubspot_list_id: r.list_id });
    } catch (e) {
      notify(errorMessage(e), "error");
    } finally {
      setBusy(false);
    }
  }

  const all = picked.length === search.results.length;
  return (
    <div style={{ display: "grid", gap: 16, padding: "4px 0 20px" }}>
      {search.summary && <p style={{ maxWidth: "80ch" }}>{search.summary}</p>}
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
        <button className="btn" type="button" onClick={() => setPicked(all ? [] : search.results.map((_, i) => i))}>
          {all ? "Clear selection" : "Select all"}
        </button>
        <button className="btn" type="button" onClick={() => downloadCsv(search)}>
          Download CSV
        </button>
        {canEdit && (
          <>
            <input
              className="input"
              style={{ flex: 1, minWidth: 260 }}
              aria-label="HubSpot list name"
              value={listName}
              maxLength={200}
              onChange={(e) => setListName(e.target.value)}
            />
            <button
              className="btn btn-primary"
              type="button"
              disabled={busy || picked.length === 0 || !listName.trim()}
              onClick={() => void addToHubSpot()}
            >
              {busy ? "Adding…" : `Add ${picked.length} to HubSpot`}
            </button>
          </>
        )}
      </div>
      {search.hubspot_list_id && (
        <p className="notice notice-plain">
          Added to a HubSpot company list. Lists with “Buyer” in the name show up as buyers on your client links.
        </p>
      )}
      <table className="table">
        <thead>
          <tr>
            <th aria-label="Select" />
            <th>Buyer</th>
            <th>Why it fits</th>
            <th>Offer first</th>
            <th>Contact</th>
            <th>Priority</th>
          </tr>
        </thead>
        <tbody>
          {search.results.map((b, i) => (
            <tr key={i}>
              <td>
                <input
                  type="checkbox"
                  aria-label={`Select ${b.company}`}
                  checked={picked.includes(i)}
                  onChange={() => setPicked(picked.includes(i) ? picked.filter((x) => x !== i) : [...picked, i])}
                />
              </td>
              <td>
                <span className="row-name">{b.company}</span>
                <span className="row-desc">{[b.city, b.region, b.country].filter(Boolean).join(", ")}</span>
                {safeUrl(b.website) && (
                  <a className="small" href={safeUrl(b.website)} target="_blank" rel="noopener noreferrer">
                    {b.website.replace(/^https?:\/\//, "").replace(/\/$/, "")}
                  </a>
                )}
              </td>
              <td style={{ maxWidth: 360 }}>
                {b.why}
                {b.sources.length > 0 && (
                  <span className="row-desc">
                    {b.sources.map((s, j) =>
                      safeUrl(s) ? (
                        <a key={j} href={safeUrl(s)} target="_blank" rel="noopener noreferrer" style={{ marginRight: 8 }}>
                          Source {j + 1}
                        </a>
                      ) : null,
                    )}
                  </span>
                )}
              </td>
              <td style={{ maxWidth: 240 }}>{b.offer_first}</td>
              <td style={{ maxWidth: 220, overflowWrap: "anywhere" }}>{b.contact}</td>
              <td className="nowrap">{b.priority}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// Model-written web addresses become links only when they're plain http(s) URLs.
function safeUrl(value: string): string | undefined {
  const v = value.trim();
  if (!v) return undefined;
  try {
    const url = new URL(/^https?:\/\//i.test(v) ? v : `https://${v}`);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : undefined;
  } catch {
    return undefined;
  }
}

function downloadCsv(search: Search) {
  const cols: (keyof Buyer)[] = ["company", "city", "region", "country", "website", "priority", "why", "offer_first", "contact", "sources"];
  const cell = (v: unknown) => {
    const text = Array.isArray(v) ? v.join(" ") : String(v ?? "");
    const safe = /^[=+\-@]/.test(text) ? `'${text}` : text; // keep spreadsheets from running it as a formula
    return `"${safe.replace(/"/g, '""')}"`;
  };
  const rows = [cols.join(","), ...search.results.map((b) => cols.map((c) => cell(b[c])).join(","))];
  const url = URL.createObjectURL(new Blob([rows.join("\n")], { type: "text/csv" }));
  const a = Object.assign(document.createElement("a"), {
    href: url,
    download: `${search.supplier.name} - ${search.region} buyers.csv`.replace(/[\\/:*?"<>|]/g, "_"),
  });
  a.click();
  URL.revokeObjectURL(url);
}
