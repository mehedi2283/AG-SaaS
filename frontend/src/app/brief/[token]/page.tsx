"use client";

import { useEffect, useState, type FormEvent } from "react";
import { useParams } from "next/navigation";

type Sender = "instantly" | "personal";
type Choice = { id: string; name: string };
type Options = {
  workspace: string;
  hubspot_connected: boolean;
  companies: Choice[];
  lead_lists: Choice[];
  instantly_accounts: string[];
  gmail_accounts: string[];
};
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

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
  const [exampleError, setExampleError] = useState<string | null>(null);
  const [gmail, setGmail] = useState("");
  const [cc, setCc] = useState("");
  const [supplier, setSupplier] = useState("");
  const [buyer, setBuyer] = useState("");
  const [leadList, setLeadList] = useState("");
  const [prompt, setPrompt] = useState("");
  const [example, setExample] = useState("");
  // What the example was written for; changing supplier, buyer or prompt means writing it again.
  const [exampleFor, setExampleFor] = useState<string | null>(null);
  const [research, setResearch] = useState(false);
  const [files, setFiles] = useState<{ id: string; name: string }[]>([]);
  const [uploading, setUploading] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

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

  const current = `${supplier}|${buyer}|${prompt.trim()}|${research}|${files.map((f) => f.id).join(",")}`;

  // Uploads each picked file straight away; the example and the saved answers refer to them by id.
  async function addFiles(picked: FileList | null) {
    if (!picked?.length) return;
    setFileError(null);
    setUploading(true);
    try {
      for (const file of Array.from(picked)) {
        if (files.length >= 3) return setFileError("Up to 3 files.");
        if (file.size > 10 * 1024 * 1024) return setFileError(`${file.name} is over 10 MB.`);
        const r = await fetch(
          `/api/public/brief/${encodeURIComponent(token)}/files?name=${encodeURIComponent(file.name)}`,
          { method: "POST", body: file, headers: { "content-type": file.type || "application/octet-stream" } },
        );
        if (!r.ok) return setFileError(r.status === 413 ? `${file.name} is too large.` : await problem(r));
        const saved = (await r.json()) as { id: string; name: string };
        setFiles((list) => [...list, saved]);
      }
    } catch {
      setFileError("Gazi didn't respond. Check your connection and try again.");
    } finally {
      setUploading(false);
    }
  }
  const exampleReady = Boolean(example.trim()) && exampleFor === current;

  async function writeExample() {
    if (
      example.trim() &&
      !window.confirm("Replace the example with a new one?")
    )
      return;
    setWriting(true);
    setExampleError(null);
    try {
      const r = await call(`${encodeURIComponent(token)}/example`, {
        method: "POST",
        body: JSON.stringify({
          supplier_id: supplier,
          buyer_id: buyer,
          prompt: prompt.trim(),
          research,
          file_ids: files.map((f) => f.id),
        }),
      });
      if (!r.ok) return setExampleError(await problem(r));
      const draft = (await r.json()) as { subject: string; body: string };
      setExample(`Subject: ${draft.subject}\n\n${draft.body}`);
      setExampleFor(current);
    } catch {
      setExampleError(
        "Gazi didn't respond. Check your connection and try again.",
      );
    } finally {
      setWriting(false);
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
    if (!supplier || !buyer || !leadList)
      return setError("Choose a supplier, a buyer and a lead list.");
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
          supplier: pick(options.companies, supplier),
          buyer: pick(options.companies, buyer),
          lead_list: pick(options.lead_lists, leadList),
          prompt: prompt.trim(),
          example: example.trim(),
          file_ids: files.map((f) => f.id),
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
    <main className="page" style={{ maxWidth: 640, margin: "0 auto" }}>
      <div className="wordmark" style={{ padding: 0 }}>
        Gazi
      </div>
      <header className="page-head" style={{ marginTop: 40, marginBottom: 8 }}>
        <div>
          <h1 className="title">Set up your campaign</h1>
          <p className="lede">
            For {options.workspace}: who sends the emails, who they go to, and
            how Gazi should write them.
          </p>
        </div>
      </header>
      {!options.hubspot_connected && (
        <p className="notice notice-plain">
          Suppliers, buyers and lead lists come from HubSpot, which isn&apos;t
          connected yet. Ask the person who sent you this link to connect it,
          then reload.
        </p>
      )}

      <form className="form" onSubmit={submit} noValidate>
        <fieldset className="field">
          <legend>Email sender</legend>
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
                <span className="row-desc">
                  A mailbox connected in Instantly
                </span>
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
                <span className="row-desc">
                  One of your connected Gmail accounts
                </span>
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
                    {!m.active && (
                      <span className="muted"> (not active in Instantly)</span>
                    )}
                    <button
                      type="button"
                      className="link-button"
                      aria-label={`Remove ${m.email}`}
                      onClick={() =>
                        setMailboxes((list) =>
                          list.filter((x) => x.email !== m.email),
                        )
                      }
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
              <span
                id="b-instantly-hint"
                className="hint"
                role="alert"
                style={{ color: "var(--danger)" }}
              >
                {mailboxError}
              </span>
            ) : (
              <span id="b-instantly-hint" className="hint">
                Type a sending mailbox and press Enter. Gazi checks it exists in
                Instantly. Add as many as you like.
              </span>
            )}
          </div>
        ) : (
          <div className="field">
            <label htmlFor="b-gmail">Gmail account</label>
            <select
              id="b-gmail"
              className="input select"
              value={gmail}
              onChange={(e) => setGmail(e.target.value)}
            >
              <option value="">
                {options.gmail_accounts.length
                  ? "Choose an account"
                  : "No Gmail accounts connected yet"}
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
          <span className="hint">
            Optional. Copied on every email in the campaign.
          </span>
        </div>

        <div className="field-row">
          <Pick
            id="b-supplier"
            label="Supplier"
            value={supplier}
            onChange={setSupplier}
            options={options.companies}
          />
          <Pick
            id="b-buyer"
            label="Buyer"
            value={buyer}
            onChange={setBuyer}
            options={options.companies}
          />
          <Pick
            id="b-leads"
            label="Lead list"
            value={leadList}
            onChange={setLeadList}
            options={options.lead_lists}
          />
        </div>

        <div className="field">
          <label htmlFor="b-prompt">Prompt</label>
          <textarea
            id="b-prompt"
            className="input textarea"
            rows={8}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
          />
          <span className="hint">
            How Gazi should write: the angle, the tone, what to mention and what
            to avoid.
          </span>
        </div>

        <div className="field">
          <label htmlFor="b-files">Attachments</label>
          {files.length > 0 && (
            <ul className="chips" aria-label="Attached files">
              {files.map((f) => (
                <li key={f.id} className="chip">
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
          <input
            id="b-files"
            type="file"
            accept="application/pdf,image/png,image/jpeg"
            multiple
            disabled={uploading || files.length >= 3}
            onChange={(e) => {
              void addFiles(e.target.files);
              e.target.value = "";
            }}
            aria-describedby="b-files-hint"
          />
          {fileError ? (
            <span id="b-files-hint" className="hint" role="alert" style={{ color: "var(--danger)" }}>
              {fileError}
            </span>
          ) : (
            <span id="b-files-hint" className="hint">
              {uploading
                ? "Uploading…"
                : "Optional. A catalogue, price list or company profile (PDF, PNG or JPEG; up to 3, 10 MB each). Gazi reads them when writing, and they're saved with your answers."}
            </span>
          )}
        </div>

        <div className="field">
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              gap: 8,
            }}
          >
            <label htmlFor="b-example">Example</label>
            <label className="check" style={{ marginLeft: "auto" }}>
              <input type="checkbox" checked={research} onChange={(e) => setResearch(e.target.checked)} />
              <span>Research online</span>
            </label>
            <button
              className="btn"
              type="button"
              disabled={writing || !supplier || !buyer || !prompt.trim()}
              onClick={() => void writeExample()}
            >
              {writing
                ? research
                  ? "Researching and writing…"
                  : "Writing…"
                : example
                  ? "Write again"
                  : "Write example"}
            </button>
          </div>
          <textarea
            id="b-example"
            className="input textarea"
            rows={10}
            value={example}
            onChange={(e) => setExample(e.target.value)}
            aria-describedby="b-example-hint"
          />
          {exampleError ? (
            <span
              id="b-example-hint"
              className="hint"
              role="alert"
              style={{ color: "var(--danger)" }}
            >
              {exampleError}
            </span>
          ) : (
            <span id="b-example-hint" className="hint">
              Choose a supplier and a buyer and write the prompt, then Gazi
              writes an example email from their HubSpot details and your
              attachments. Tick Research online to let Gazi also look things up
              on the web (slower, up to a minute). Edit it until it reads right;
              Gazi matches it when writing the campaign.
            </span>
          )}
        </div>

        {error && (
          <p className="notice notice-error" role="alert">
            {error}
          </p>
        )}
        <div>
          <button
            className="btn btn-primary"
            type="submit"
            disabled={busy || !exampleReady}
          >
            {busy ? "Saving…" : "Save campaign setup"}
          </button>
          {!exampleReady && (
            <p className="hint" style={{ marginTop: 8 }}>
              {example.trim()
                ? "The supplier, buyer, prompt, files or research setting changed. Write the example again and check it before saving."
                : "Write the example and check it first. Nothing is saved until you do."}
            </p>
          )}
        </div>
      </form>
    </main>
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
