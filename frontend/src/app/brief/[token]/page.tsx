"use client";

import { useEffect, useMemo, useState, type FormEvent } from "react";
import { useParams } from "next/navigation";

import { FindBuyers, type BuyersClient } from "@/components/buyers/FindBuyers";
import { readEvents } from "@/lib/api";

type Sender = "instantly" | "personal";
type Choice = { id: string; name: string };
type Options = {
  workspace: string;
  hubspot_connected: boolean;
  companies: Choice[];
  suppliers: Choice[];
  buyers: Choice[];
  lead_lists: Choice[];
  instantly_accounts: string[];
  models: string[];
  default_model: string;
  gmail_accounts: string[];
};
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const MAX_FILES = 5;
const MB = 1024 * 1024;
const MAX_FILE_MB = 25; // per file (the server and the API check it too)
const MAX_AI_MB = 30; // all files the AI reads in one go
type ExampleEvent =
  | { type: "status"; status: string }
  | { type: "delta"; field: "subject" | "body"; text: string }
  | { type: "retry"; problems: string[] }
  | { type: "done"; subject: string; body: string; findings: { fact: string; source: string }[] }
  | { type: "error"; error_code: string; detail: string };
type BriefFile = { id: string; name: string; purpose: "reference" | "banner"; url: string | null; size_bytes: number };
// Set to false to hide the Find buyers tab on client links (the feature stays in the app).
const SHOW_FIND_BUYERS = true;

// No sign-in here: the secret link itself is the access. The API resolves it to the workspace.
async function call(path: string, init?: RequestInit): Promise<Response> {
  return fetch(`/api/public/brief/${path}`, {
    ...init,
    headers: { "content-type": "application/json" },
  });
}

async function problem(r: Response): Promise<string> {
  const body = (await r.json().catch(() => null)) as { detail?: string } | null;
  return body?.detail ?? `Something went wrong (${r.status}). Try again.`;
}

export default function CampaignBriefPage() {
  const { token } = useParams<{ token: string }>();
  const [options, setOptions] = useState<Options | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [sender, setSender] = useState<Sender>("instantly");
  const [instantlyAccount, setInstantlyAccount] = useState("");
  const [mailboxes, setMailboxes] = useState<
    { email: string; active: boolean }[]
  >([]);
  const [checking, setChecking] = useState(false);
  const [mailboxError, setMailboxError] = useState<string | null>(null);
  const [writing, setWriting] = useState(false);
  const [searching, setSearching] = useState(false); // Research online: the AI is searching before it writes
  const [exampleStream, setExampleStream] = useState<AbortController | null>(null);
  const [exampleError, setExampleError] = useState<string | null>(null);
  const [gmail, setGmail] = useState("");
  const [cc, setCc] = useState("");
  const [supplier, setSupplier] = useState("");
  const [buyers, setBuyers] = useState<string[]>([]);
  const [previewBuyer, setPreviewBuyer] = useState("");
  // The example is written for one selected buyer; the campaign uses the same setup for all of them.
  const buyer = buyers.includes(previewBuyer) ? previewBuyer : (buyers[0] ?? "");
  const [leadList, setLeadList] = useState("");
  const [prompt, setPrompt] = useState("");
  const [example, setExample] = useState(""); // the AI's latest draft (types out live)
  const [versions, setVersions] = useState<string[]>([]); // every finished AI draft: Version 1, 2, 3...
  const [finalEmail, setFinalEmail] = useState(""); // what is saved and sent: a chosen version, edited freely
  const [signature, setSignature] = useState("");
  const [bannerPosition, setBannerPosition] = useState<"top" | "middle" | "bottom">("middle");
  // What the example was written for; changing supplier, buyer or prompt means writing it again.
  const [exampleFor, setExampleFor] = useState<string | null>(null);
  const [research, setResearch] = useState(false);
  const [model, setModel] = useState("");
  const [findings, setFindings] = useState<{ fact: string; source: string }[]>([]);
  const [files, setFiles] = useState<BriefFile[]>([]);
  const [changes, setChanges] = useState(""); // "change something" box under the example
  const [revisions, setRevisions] = useState<string[]>([]); // every change asked for, saved with the answers
  const [uploading, setUploading] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [tab, setTab] = useState<"setup" | "buyers">("setup");
  const [buyersNotice, setBuyersNotice] = useState<{ message: string; tone: "done" | "error" } | null>(null);
  // Find buyers through this link: the API scopes every search to the link that started it.
  const buyersClient = useMemo<BuyersClient>(() => {
    const send = async <T,>(path: string, init?: RequestInit): Promise<T> => {
      const r = await fetch(`/api/public/brief/${encodeURIComponent(token)}/buyer-searches${path}`, init);
      if (r.status === 413) throw new Error("That file is too large for the server to accept.");
      if (!r.ok) throw new Error(await problem(r));
      return (await r.json()) as T;
    };
    return {
      get: (path) => send(path),
      post: (path, body) =>
        send(path, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
      upload: (path, file) =>
        send(path, { method: "POST", body: file, headers: { "content-type": file.type || "application/octet-stream" } }),
      del: async (path) => {
        const r = await fetch(`/api/public/brief/${encodeURIComponent(token)}/buyer-searches${path}`, {
          method: "DELETE",
        });
        if (!r.ok) throw new Error(await problem(r));
      },
    };
  }, [token]);

  useEffect(() => {
    call(encodeURIComponent(token))
      .then(async (r) => {
        if (r.status === 404)
          return setLoadError(
            "This link doesn't work any more. Ask for a new one.",
          );
        if (!r.ok) return setLoadError(await problem(r));
        setOptions((await r.json()) as Options);
      })
      .catch(() =>
        setLoadError(
          "Gazi didn't respond. Check your connection and reload the page.",
        ),
      );
  }, [token]);

  const pick = (list: Choice[], id: string) => list.find((c) => c.id === id);

  const current = `${supplier}|${buyer}|${prompt.trim()}|${research}|${model}|${files.filter((f) => f.purpose !== "banner").map((f) => f.id).join(",")}`; // a banner is placed by code, so adding one needs no rewrite

  // Uploads each picked file straight away; the example and the saved answers refer to them by id.
  async function addFiles(picked: FileList | null, purpose: BriefFile["purpose"]) {
    if (!picked?.length) return;
    setFileError(null);
    setUploading(true);
    let count = files.length;
    let total = files.reduce((sum, f) => sum + f.size_bytes, 0);
    try {
      for (const file of Array.from(picked)) {
        if (count >= MAX_FILES) return setFileError(`Up to ${MAX_FILES} files in all.`);
        if (file.size > MAX_FILE_MB * MB)
          return setFileError(`${file.name} is over ${MAX_FILE_MB} MB. Use a smaller (compressed) version.`);
        if (total + file.size > MAX_AI_MB * MB)
          return setFileError(`All files together must stay under ${MAX_AI_MB} MB, so the AI can read them at once.`);
        const query = `name=${encodeURIComponent(file.name)}&purpose=${purpose}`;
        const r = await fetch(`/api/public/brief/${encodeURIComponent(token)}/files?${query}`, {
          method: "POST",
          body: file,
          headers: { "content-type": file.type || "application/octet-stream" },
        });
        if (!r.ok)
          return setFileError(
            r.status === 413 ? `${file.name} is too large for the server to accept.` : await problem(r),
          );
        const saved = (await r.json()) as BriefFile;
        setFiles((list) => [...list, saved]);
        count += 1;
        total += file.size;
      }
    } catch {
      setFileError("Gazi didn't respond. Check your connection and try again.");
    } finally {
      setUploading(false);
    }
  }
  const exampleReady = Boolean(example.trim()) && exampleFor === current;

  // revise: rewrite the current example with the requested changes instead of starting over.
  // Write example / Rewrite: the email types out live (subject, then body). Stop aborts; nothing changes then.
  async function writeExample(revise = false) {
    if (!revise && example.trim() && !window.confirm("Replace the example with a new one?")) return;
    const controller = new AbortController();
    const before = example;
    setExampleStream(controller);
    setWriting(true);
    setSearching(false);
    setExampleError(null);
    let subject = "";
    let text = "";
    const show = () => setExample(`Subject: ${subject}\n\n${text}`);
    try {
      const r = await fetch(`/api/public/brief/${encodeURIComponent(token)}/example/stream`, {
        method: "POST",
        signal: controller.signal,
        headers: { "content-type": "application/json", accept: "text/event-stream" },
        body: JSON.stringify({
          supplier_id: supplier,
          buyer_id: buyer,
          prompt: prompt.trim(),
          research,
          model: model || options?.default_model,
          file_ids: files.map((f) => f.id),
          ...(revise ? { previous: example, changes: changes.trim() } : {}),
        }),
      });
      if (!r.ok || !r.body) return setExampleError(await problem(r));
      let finished = false;
      await readEvents(r.body, (event) => {
        const e = event as ExampleEvent;
        if (e.type === "status") setSearching(e.status === "searching");
        else if (e.type === "delta") {
          setSearching(false);
          if (e.field === "subject") subject += e.text;
          else text += e.text;
          show();
        } else if (e.type === "retry") {
          subject = "";
          text = "";
          setExample("");
          setExampleError(`Fixing the draft: ${e.problems.join("; ")}`);
        } else if (e.type === "done") {
          finished = true;
          setExampleError(null);
          const draft = `Subject: ${e.subject}\n\n${e.body}`;
          setExample(draft);
          setFindings(e.findings);
          setVersions((list) => [...list, draft]);
          setFinalEmail((current) => current || draft); // start the final email from the first draft
          setExampleFor(current);
          if (revise) {
            setRevisions((list) => [...list, changes.trim()]);
            setChanges("");
          }
        } else {
          setExampleError(e.detail);
        }
      });
      if (!finished) setExample(before); // ended without a finished draft: keep the last good one
    } catch {
      setExample(before);
      if (!controller.signal.aborted) setExampleError("Gazi didn't respond. Check your connection and try again.");
    } finally {
      setWriting(false);
      setSearching(false);
      setExampleStream(null);
    }
  }

  // Checks the typed address against the workspace's Instantly accounts, then adds it.
  async function addMailbox() {
    const email = instantlyAccount.trim().toLowerCase();
    if (!email) return;
    if (!EMAIL.test(email))
      return setMailboxError("That isn't a valid email address.");
    if (mailboxes.some((m) => m.email === email))
      return setInstantlyAccount("");
    setChecking(true);
    setMailboxError(null);
    try {
      const r = await call(`${encodeURIComponent(token)}/instantly-account`, {
        method: "POST",
        body: JSON.stringify({ email }),
      });
      if (!r.ok) return setMailboxError(await problem(r));
      const found = (await r.json()) as { email: string; active: boolean };
      setMailboxes((m) => [...m, found]);
      setInstantlyAccount("");
    } catch {
      setMailboxError(
        "Gazi didn't respond. Check your connection and try again.",
      );
    } finally {
      setChecking(false);
    }
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    const from =
      sender === "instantly"
        ? mailboxes.map((m) => m.email)
        : gmail
          ? [gmail]
          : [];
    if (from.length === 0)
      return setError(
        sender === "instantly"
          ? "Add at least one Instantly email account (type it and press Enter)."
          : "Choose the email address the campaign sends from.",
      );
    if (cc.trim() && !EMAIL.test(cc.trim()))
      return setError("The Cc address isn't a valid email.");
    if (!supplier || buyers.length === 0 || !leadList)
      return setError("Choose a supplier, at least one buyer and a lead list.");
    if (!prompt.trim())
      return setError("Write a prompt so Gazi knows what to say.");
    if (!exampleReady)
      return setError("Write the example and check it before saving.");
    if (!options) return;
    setError(null);
    setBusy(true);
    try {
      const r = await call(encodeURIComponent(token), {
        method: "POST",
        body: JSON.stringify({
          sender,
          sender_emails: from,
          cc: cc.trim() || null,
          supplier: pick(options.suppliers, supplier),
          buyers: buyers.map((id) => pick(options.buyers, id)),
          example_for: pick(options.buyers, buyer),
          lead_list: pick(options.lead_lists, leadList),
          prompt: prompt.trim(),
          example: finalEmail.trim(),
          versions,
          banner_position: bannerPosition,
          signature: signature.trim() || null,
          file_ids: files.map((f) => f.id),
          model: model || options.default_model,
          revisions,
        }),
      });
      if (!r.ok) return setError(await problem(r));
      setSaved(true);
    } catch {
      setError("Gazi didn't respond. Check your connection and try again.");
    } finally {
      setBusy(false);
    }
  }

  if (loadError || !options) {
    return (
      <main className="center">
        <div className="welcome">
          <div className="wordmark" style={{ padding: 0 }}>
            Gazi
          </div>
          {loadError ? (
            <p
              className="notice notice-error"
              role="alert"
              style={{ marginTop: 40 }}
            >
              {loadError}
            </p>
          ) : (
            <p className="muted" style={{ marginTop: 40 }}>
              Loading…
            </p>
          )}
        </div>
      </main>
    );
  }

  if (saved) {
    return (
      <main className="center">
        <div className="welcome">
          <div className="wordmark" style={{ padding: 0 }}>
            Gazi
          </div>
          <h1 className="title" style={{ marginTop: 40 }}>
            Campaign setup saved
          </h1>
          <p className="lede">
            Thanks. We&apos;ll write the emails from this and send them for your
            approval first.
          </p>
          <button
            className="btn"
            style={{ marginTop: 24 }}
            onClick={() => setSaved(false)}
          >
            Edit the setup
          </button>
        </div>
      </main>
    );
  }

  return (
    <div className="brief-page">
      <header className="brief-top">
        <div className="wordmark" style={{ padding: 0 }}>
          Gazi
        </div>
        <span className="muted small">Campaign setup for {options.workspace}</span>
      </header>

      <main className="brief">
        {SHOW_FIND_BUYERS && (
        <div className="tabs" role="tablist" aria-label="Client page" style={{ marginBottom: 28 }}>
          {(
            [
              ["setup", "Campaign setup"],
              ["buyers", "Find buyers"],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              role="tab"
              className="tab"
              aria-selected={tab === key}
              onClick={() => setTab(key)}
            >
              {label}
            </button>
          ))}
        </div>
        )}
        <div>
          <h1 className="title">{tab === "setup" ? "Set up your campaign" : "Find buyers"}</h1>
          <p className="lede">
            {tab === "setup"
              ? "Tell Gazi who sends the emails, who they go to and how to write them. Then write an example on the right, check it, and save."
              : "Gazi reads the supplier's catalogues and searches the web for companies in a region that import or would buy these products: import records, websites, directories and news. It takes 5 to 15 minutes."}
          </p>
        </div>
        {!options.hubspot_connected && (
          <p className="notice notice-plain" style={{ marginTop: 20 }}>
            Suppliers, buyers and lead lists come from HubSpot, which isn&apos;t connected yet. Ask the person who sent
            you this link to connect it, then reload.
          </p>
        )}

        {tab === "buyers" && (
          <div style={{ marginTop: 28 }}>
            {buyersNotice && (
              <p
                className={buyersNotice.tone === "error" ? "notice notice-error" : "notice notice-plain"}
                role="status"
                style={{ marginBottom: 20 }}
              >
                {buyersNotice.message}
              </p>
            )}
            <FindBuyers
              options={{
                hubspot_connected: options.hubspot_connected,
                suppliers: options.suppliers,
                models: options.models,
                default_model: options.default_model,
              }}
              client={buyersClient}
              notify={(message, tone = "done") => setBuyersNotice({ message, tone })}
              canEdit
            />
          </div>
        )}

        <form
          className="brief-grid"
          onSubmit={submit}
          noValidate
          style={tab === "setup" ? undefined : { display: "none" }} // kept mounted so the answers survive a tab switch
        >
          <div className="brief-main">
            <section className="brief-card" aria-labelledby="s-who">
              <h2 className="brief-step" id="s-who">
                <span className="n" aria-hidden="true">1</span>Who it&apos;s from and to
              </h2>
              <div className="field-row">
                <Pick id="b-supplier" label="Supplier" value={supplier} onChange={setSupplier} options={options.suppliers} />
                <Pick id="b-leads" label="Lead list" value={leadList} onChange={setLeadList} options={options.lead_lists} />
              </div>
              <BuyerPicker options={options.buyers} selected={buyers} onChange={setBuyers} />
            </section>

            <section className="brief-card" aria-labelledby="s-how">
              <h2 className="brief-step" id="s-how">
                <span className="n" aria-hidden="true">2</span>How Gazi should write
              </h2>
              <div className="field">
                <label htmlFor="b-prompt">Prompt</label>
                <textarea
                  id="b-prompt"
                  className="input textarea"
                  rows={9}
                  value={prompt}
                  onChange={(e) => setPrompt(e.target.value)}
                />
                <span className="hint">The angle, the tone, what to mention and what to avoid.</span>
              </div>

              <div className="field">
                <span style={{ fontSize: "var(--t-14)", fontWeight: 500 }}>Attachments</span>
                {files.length > 0 && (
                  <ul className="chips" aria-label="Attached files">
                    {files.map((f) => (
                      <li key={f.id} className="chip">
                        {f.purpose === "banner" && <strong>Banner · </strong>}
                        {f.name}
                        <button
                          type="button"
                          className="link-button"
                          aria-label={`Remove ${f.name}`}
                          onClick={() => setFiles((list) => list.filter((x) => x.id !== f.id))}
                        >
                          ×
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
                <div className="file-pick">
                  <label htmlFor="b-files">Files for the AI to read</label>
                  <input
                    id="b-files"
                    type="file"
                    accept="application/pdf,image/png,image/jpeg"
                    multiple
                    disabled={uploading || files.length >= MAX_FILES}
                    onChange={(e) => {
                      void addFiles(e.target.files, "reference");
                      e.target.value = "";
                    }}
                    aria-describedby="b-files-hint"
                  />
                </div>
                <div className="file-pick">
                  <label htmlFor="b-banners">Banner images for the email</label>
                  <input
                    id="b-banners"
                    type="file"
                    accept="image/png,image/jpeg"
                    multiple
                    disabled={uploading || files.length >= MAX_FILES}
                    onChange={(e) => {
                      void addFiles(e.target.files, "banner");
                      e.target.value = "";
                    }}
                    aria-describedby="b-files-hint"
                  />
                </div>
                {fileError ? (
                  <span id="b-files-hint" className="hint" role="alert" style={{ color: "var(--danger)" }}>
                    {fileError}
                  </span>
                ) : (
                  <span id="b-files-hint" className="hint">
                    {uploading
                      ? "Uploading…"
                      : `Optional. Files for the AI: catalogue, price list, company profile (PDF, PNG or JPEG). Banners: images shown in the first email, where you choose. Up to ${MAX_FILES} files, ${MAX_FILE_MB} MB each, ${MAX_AI_MB} MB in all. Refer to them by name in the prompt to say what each is for.`}
                  </span>
                )}
              </div>
              {files.some((f) => f.purpose === "banner") && (
                <div className="field">
                  <label htmlFor="b-banner-pos">Banner position</label>
                  <select
                    id="b-banner-pos"
                    className="input select"
                    value={bannerPosition}
                    onChange={(e) => setBannerPosition(e.target.value as typeof bannerPosition)}
                  >
                    <option value="middle">After the first paragraph (recommended)</option>
                    <option value="top">At the top</option>
                    <option value="bottom">Above the signature</option>
                  </select>
                  <span className="hint">
                    First email only. An image at the very top makes a cold email look like an advert, so after the
                    opening line usually does better.
                  </span>
                </div>
              )}
            </section>

            <section className="brief-card" aria-labelledby="s-sender">
              <h2 className="brief-step" id="s-sender">
                <span className="n" aria-hidden="true">3</span>Sender
              </h2>
              <fieldset className="field">
                <legend className="sr-only">Email sender</legend>
                <div className="choice-row">
                  <label className="choice">
                    <input
                      type="radio"
                      name="sender"
                      checked={sender === "instantly"}
                      onChange={() => setSender("instantly")}
                    />
                    <span>
                      <span className="row-name">Instantly</span>
                      <span className="row-desc">A mailbox connected in Instantly</span>
                    </span>
                  </label>
                  <label className="choice">
                    <input
                      type="radio"
                      name="sender"
                      checked={sender === "personal"}
                      onChange={() => setSender("personal")}
                    />
                    <span>
                      <span className="row-name">Personal</span>
                      <span className="row-desc">One of your connected Gmail accounts</span>
                    </span>
                  </label>
                </div>
              </fieldset>

              {sender === "instantly" ? (
                <div className="field">
                  <label htmlFor="b-instantly">Instantly email accounts</label>
                  {mailboxes.length > 0 && (
                    <ul className="chips" aria-label="Added email accounts">
                      {mailboxes.map((m) => (
                        <li key={m.email} className="chip">
                          {m.email}
                          {!m.active && <span className="muted"> (not active in Instantly)</span>}
                          <button
                            type="button"
                            className="link-button"
                            aria-label={`Remove ${m.email}`}
                            onClick={() => setMailboxes((list) => list.filter((x) => x.email !== m.email))}
                          >
                            ×
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                  <div style={{ display: "flex", gap: 8 }}>
                    <input
                      id="b-instantly"
                      className="input"
                      type="email"
                      list="b-instantly-list"
                      autoComplete="off"
                      placeholder="name@yourcompany.com"
                      value={instantlyAccount}
                      onChange={(e) => {
                        setInstantlyAccount(e.target.value);
                        setMailboxError(null);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault(); // Enter adds the address instead of submitting the form
                          void addMailbox();
                        }
                      }}
                      aria-invalid={mailboxError ? true : undefined}
                      aria-describedby="b-instantly-hint"
                    />
                    <button
                      className="btn"
                      type="button"
                      disabled={checking || !instantlyAccount.trim()}
                      onClick={() => void addMailbox()}
                    >
                      {checking ? "Checking…" : "Add"}
                    </button>
                  </div>
                  <datalist id="b-instantly-list">
                    {options.instantly_accounts.map((a) => (
                      <option key={a} value={a} />
                    ))}
                  </datalist>
                  {mailboxError ? (
                    <span id="b-instantly-hint" className="hint" role="alert" style={{ color: "var(--danger)" }}>
                      {mailboxError}
                    </span>
                  ) : (
                    <span id="b-instantly-hint" className="hint">
                      Type a sending mailbox and press Enter. Gazi checks it exists in Instantly. Add as many as you
                      like.
                    </span>
                  )}
                </div>
              ) : (
                <div className="field">
                  <label htmlFor="b-gmail">Gmail account</label>
                  <select id="b-gmail" className="input select" value={gmail} onChange={(e) => setGmail(e.target.value)}>
                    <option value="">
                      {options.gmail_accounts.length ? "Choose an account" : "No Gmail accounts connected yet"}
                    </option>
                    {options.gmail_accounts.map((a) => (
                      <option key={a}>{a}</option>
                    ))}
                  </select>
                </div>
              )}

              <div className="field">
                <label htmlFor="b-cc">Cc</label>
                <input
                  id="b-cc"
                  className="input"
                  type="email"
                  placeholder="sales@yourcompany.com"
                  value={cc}
                  onChange={(e) => setCc(e.target.value)}
                />
                <span className="hint">Optional. Copied on every email in the campaign.</span>
              </div>
              <div className="field">
                <label htmlFor="b-signature">Signature</label>
                <textarea
                  id="b-signature"
                  className="input textarea"
                  rows={4}
                  maxLength={2000}
                  placeholder={"Abbas Husain\nHusaina Global Inc.\n+1 312 000 0000"}
                  value={signature}
                  onChange={(e) => setSignature(e.target.value)}
                />
                <span className="hint">Added under every email. Stored encrypted.</span>
              </div>
            </section>
          </div>

          <aside className="brief-side" aria-label="Example email">
            <section className="brief-card" aria-labelledby="s-example">
              <div className="brief-side-head">
                <h2 className="brief-step" id="s-example">
                  <span className="n" aria-hidden="true">4</span>Example email
                </h2>
                <div style={{ display: "flex", alignItems: "center", gap: 14, flexWrap: "wrap" }}>
                  <label htmlFor="b-model" className="sr-only">
                    Model
                  </label>
                  <select
                    id="b-model"
                    className="input select"
                    style={{ height: 34, width: "auto" }}
                    value={model || options.default_model}
                    onChange={(e) => setModel(e.target.value)}
                    title="The AI model that writes the example"
                  >
                    {options.models.map((m) => (
                      <option key={m} value={m}>
                        {m}
                        {m === options.default_model ? " (default)" : ""}
                      </option>
                    ))}
                  </select>
                  <label className="check">
                    <input type="checkbox" checked={research} onChange={(e) => setResearch(e.target.checked)} />
                    <span>Research online</span>
                  </label>
                </div>
              </div>
              {buyers.length > 1 && (
                <div className="field">
                  <label htmlFor="b-example-for">Example for</label>
                  <select
                    id="b-example-for"
                    className="input select"
                    value={buyer}
                    onChange={(e) => setPreviewBuyer(e.target.value)}
                  >
                    {buyers.map((id) => (
                      <option key={id} value={id}>
                        {pick(options.buyers, id)?.name ?? id}
                      </option>
                    ))}
                  </select>
                  <span className="hint">
                    One example is enough to check the wording: the campaign writes to all {buyers.length} buyers the
                    same way.
                  </span>
                </div>
              )}
              {exampleStream ? (
                <button className="btn btn-block" type="button" onClick={() => exampleStream.abort()}>
                  {searching ? "Searching the web… (Stop)" : "Writing… (Stop)"}
                </button>
              ) : (
                <button
                  className="btn btn-block"
                  type="button"
                  disabled={writing || !supplier || !buyer || !prompt.trim()}
                  onClick={() => void writeExample()}
                >
                  {example ? "Write again" : "Write example"}
                </button>
              )}
              <label htmlFor="b-example" className="sr-only">
                Example email
              </label>
              <textarea
                id="b-example"
                className="input textarea"
                rows={14}
                value={example}
                readOnly
                placeholder="Choose a supplier and at least one buyer and write the prompt, then click Write example. The AI's draft appears here; your final email goes in the box below."
                aria-describedby="b-example-hint"
              />
              {exampleError ? (
                <span id="b-example-hint" className="hint" role="alert" style={{ color: "var(--danger)" }}>
                  {exampleError}
                </span>
              ) : (
                <span id="b-example-hint" className="hint">
                  The AI&apos;s latest draft. Ask for changes below; every draft is kept under Versions, and the one you
                  like goes into the Final email.
                </span>
              )}
              {example.trim() && (
                <div className="field">
                  <label htmlFor="b-changes">Change something</label>
                  <div style={{ display: "flex", gap: 8 }}>
                    <input
                      id="b-changes"
                      className="input"
                      placeholder="e.g. Make it shorter and mention the organic certification"
                      value={changes}
                      maxLength={2000}
                      onChange={(e) => setChanges(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && changes.trim() && !writing) {
                          e.preventDefault(); // Enter rewrites instead of submitting the form
                          void writeExample(true);
                        }
                      }}
                    />
                    <button
                      className="btn"
                      type="button"
                      disabled={writing || !changes.trim() || !supplier || !buyer || !prompt.trim()}
                      onClick={() => void writeExample(true)}
                    >
                      {writing ? "Rewriting…" : "Rewrite"}
                    </button>
                  </div>
                  {revisions.length > 0 && (
                    <div className="hint">
                      Changes so far:
                      <ol className="changes">
                        {revisions.map((r, i) => (
                          <li key={i}>{r}</li>
                        ))}
                      </ol>
                    </div>
                  )}
                </div>
              )}
            </section>

            {versions.length > 0 && (
              <section className="brief-card" aria-labelledby="s-versions">
                <h2 className="section-title" id="s-versions" style={{ fontSize: "var(--t-15)" }}>
                  Versions
                </h2>
                <ol className="versions">
                  {versions.map((v, i) => (
                    <li key={i}>
                      <details open={i === versions.length - 1}>
                        <summary>
                          Version {i + 1}
                          <span className="muted small">
                            {i === 0 ? " · first draft" : ` · after change ${i}: ${revisions[i - 1] ?? ""}`}
                          </span>
                        </summary>
                        <div className="version-text">{v}</div>
                        <div style={{ display: "flex", gap: 8 }}>
                          <button className="btn btn-quiet" type="button" onClick={() => setFinalEmail(v)}>
                            Use in final email
                          </button>
                          <button
                            className="btn btn-quiet"
                            type="button"
                            onClick={() => void navigator.clipboard.writeText(v)}
                          >
                            Copy
                          </button>
                        </div>
                      </details>
                    </li>
                  ))}
                </ol>
              </section>
            )}



            {findings.length > 0 && (
              <section className="brief-card" aria-labelledby="s-findings">
                <h2 className="section-title" id="s-findings" style={{ fontSize: "var(--t-15)" }}>
                  What Gazi used
                </h2>
                <ul className="findings">
                  {findings.map((f, i) => (
                    <li key={i}>
                      <span>{f.fact}</span>
                      <Source value={f.source} />
                    </li>
                  ))}
                </ul>
                <span className="hint">Check these before saving. Facts from the web can be out of date.</span>
              </section>
            )}
          </aside>

          <div className="brief-wide">
            <div className="brief-final">
              {versions.length > 0 && (
                <section className="brief-card" aria-labelledby="s-final">
                  <h2 className="brief-step" id="s-final">
                    <span className="n" aria-hidden="true">5</span>Final email
                  </h2>
                  <div className="field">
                    <label htmlFor="b-final" className="sr-only">
                      Final email
                    </label>
                    <textarea
                      id="b-final"
                      className="input textarea"
                      rows={12}
                      value={finalEmail}
                      onChange={(e) => setFinalEmail(e.target.value)}
                      aria-describedby="b-final-hint"
                    />
                    <span id="b-final-hint" className="hint">
                      This is the email that is saved and sent. It starts from the first version: pick another with
                      &quot;Use in final email&quot;, paste one in, or edit it by hand.
                    </span>
                  </div>
                </section>
              )}
              {finalEmail.trim() && (
                <section className="brief-card" aria-labelledby="s-preview">
                  <h2 className="section-title" id="s-preview" style={{ fontSize: "var(--t-15)" }}>
                    Preview
                  </h2>
                  <EmailPreview
                    text={finalEmail}
                    banners={files.filter((f) => f.purpose === "banner" && f.url).map((f) => ({ src: f.url ?? "", alt: f.name }))}
                    position={bannerPosition}
                    signature={signature}
                  />
                </section>
              )}
            </div>
            <div className="brief-card brief-save">
              {error && (
                <p className="notice notice-error" role="alert">
                  {error}
                </p>
              )}
              <button
                className="btn btn-primary btn-block"
                type="submit"
                disabled={busy || !exampleReady || !finalEmail.trim()}
              >
                {busy ? "Saving…" : "Save campaign setup"}
              </button>
              {!exampleReady && (
                <p className="hint">
                  {example.trim()
                    ? "Something changed since the example was written. Write it again and check it before saving."
                    : "Write the example and check it first. Nothing is saved until you do."}
                </p>
              )}
            </div>
          </div>
        </form>
      </main>
    </div>
  );
}

// A web address becomes a link (opened in a new tab); "HubSpot" and file names are shown as labels.
function Source({ value }: { value: string }) {
  let url: URL | null = null;
  try {
    url = /^https?:\/\//i.test(value) ? new URL(value) : null;
  } catch {
    url = null;
  }
  if (url) {
    return (
      <a className="src" href={url.href} target="_blank" rel="noopener noreferrer">
        Web · {url.hostname.replace(/^www\./, "")}
      </a>
    );
  }
  return <span className="src">{value === "HubSpot" ? "HubSpot" : `File · ${value}`}</span>;
}

// Several buyers can share one setup. A searchable checklist: a plain <select multiple> is hard to use.
function BuyerPicker(props: { options: Choice[]; selected: string[]; onChange: (ids: string[]) => void }) {
  const [query, setQuery] = useState("");
  const shown = props.options.filter((o) => o.name.toLowerCase().includes(query.trim().toLowerCase()));
  const allShown = shown.length > 0 && shown.every((o) => props.selected.includes(o.id));
  const toggle = (id: string) =>
    props.onChange(props.selected.includes(id) ? props.selected.filter((x) => x !== id) : [...props.selected, id]);
  const toggleShown = () =>
    props.onChange(
      allShown
        ? props.selected.filter((id) => !shown.some((o) => o.id === id))
        : [...props.selected, ...shown.map((o) => o.id).filter((id) => !props.selected.includes(id))],
    );
  return (
    <fieldset className="field">
      <legend style={{ fontSize: "var(--t-14)", fontWeight: 500 }}>
        Buyers{" "}
        <span className="muted" style={{ fontWeight: 400 }}>
          ({props.selected.length} selected)
        </span>
      </legend>
      <div style={{ display: "flex", gap: 8 }}>
        <input
          className="input"
          type="search"
          placeholder="Search buyers"
          aria-label="Search buyers"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <button className="btn" type="button" onClick={toggleShown} disabled={shown.length === 0}>
          {allShown ? "Clear" : query.trim() ? "Select shown" : "Select all"}
        </button>
      </div>
      <div className="checklist" role="group" aria-label="Buyers">
        {shown.map((o) => (
          <label key={o.id} className="check">
            <input type="checkbox" checked={props.selected.includes(o.id)} onChange={() => toggle(o.id)} />
            <span>{o.name}</span>
          </label>
        ))}
        {shown.length === 0 && <span className="muted small">No buyers match.</span>}
      </div>
      <span className="hint">The campaign uses the same sender, prompt and example style for every buyer you tick.</span>
    </fieldset>
  );
}

// The final email as the buyer will see it: the banner where it was placed, then the signature.
function EmailPreview(props: {
  text: string;
  banners: { src: string; alt: string }[];
  position: "top" | "middle" | "bottom";
  signature: string;
}) {
  const [subjectLine, ...rest] = props.text.split("\n");
  const hasSubject = subjectLine.toLowerCase().startsWith("subject:");
  const paragraphs = (hasSubject ? rest : [subjectLine, ...rest]).join("\n").trim().split(/\n\s*\n/);
  const images = props.banners.map((b) => (
    // eslint-disable-next-line @next/next/no-img-element -- a plain image, as it will appear in the email
    <img key={b.src} src={b.src} alt={b.alt} />
  ));
  return (
    <div className="email-preview">
      {hasSubject && <strong>{subjectLine.replace(/^subject:\s*/i, "")}</strong>}
      {props.position === "top" && images}
      {paragraphs.map((p, i) => (
        <div key={i} style={{ whiteSpace: "pre-wrap" }}>
          {p}
          {i === 0 && props.position === "middle" && images.length > 0 && <div style={{ marginTop: 14 }}>{images}</div>}
        </div>
      ))}
      {props.position === "bottom" && images}
      {props.signature.trim() && (
        <div className="muted" style={{ whiteSpace: "pre-wrap" }}>
          {props.signature.trim()}
        </div>
      )}
    </div>
  );
}

function Pick(props: {
  id: string;
  label: string;
  value: string;
  onChange: (v: string) => void;
  options: Choice[];
}) {
  return (
    <div className="field">
      <label htmlFor={props.id}>{props.label}</label>
      <select
        id={props.id}
        className="input select"
        style={{ width: "100%", minWidth: 0 }}
        value={props.value}
        onChange={(e) => props.onChange(e.target.value)}
      >
        <option value="">Choose</option>
        {props.options.map((o) => (
          <option key={o.id} value={o.id}>
            {o.name}
          </option>
        ))}
      </select>
    </div>
  );
}
