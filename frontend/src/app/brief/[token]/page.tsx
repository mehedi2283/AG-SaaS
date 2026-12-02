"use client";

import { useState, type FormEvent } from "react";

// shortcut: demo options until suppliers, buyers, lead lists and connected Gmail accounts come from the API.
const GMAIL_ACCOUNTS = ["abbas@husainaglobal.com", "sales@husainaglobal.com"];
const SUPPLIERS = ["Jindal Home", "Foodco"];
const BUYERS = ["House of Spice"];
const LEAD_LISTS = ["Spice importers"];

type Sender = "instantly" | "personal";
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

export default function CampaignBriefPage() {
  const [sender, setSender] = useState<Sender>("instantly");
  const [instantlyAccount, setInstantlyAccount] = useState("");
  const [gmail, setGmail] = useState("");
  const [cc, setCc] = useState("");
  const [supplier, setSupplier] = useState("");
  const [buyer, setBuyer] = useState("");
  const [leadList, setLeadList] = useState("");
  const [prompt, setPrompt] = useState("");
  const [example, setExample] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  function submit(event: FormEvent) {
    event.preventDefault();
    const from = sender === "instantly" ? instantlyAccount.trim() : gmail;
    if (!EMAIL.test(from)) return setError("Choose the email address the campaign sends from.");
    if (cc.trim() && !EMAIL.test(cc.trim())) return setError("The Cc address isn't a valid email.");
    if (!supplier || !buyer || !leadList) return setError("Choose a supplier, a buyer and a lead list.");
    if (!prompt.trim()) return setError("Write a prompt so Gazi knows what to say.");
    setError(null);
    // shortcut: not sent anywhere yet; saving to the workspace comes with the backend for private links.
    setSaved(true);
  }

  if (saved) {
    return (
      <main className="center">
        <div className="welcome">
          <div className="wordmark" style={{ padding: 0 }}>Gazi</div>
          <h1 className="title" style={{ marginTop: 40 }}>Campaign setup saved</h1>
          <p className="lede">Thanks. We&apos;ll write the emails from this and send them for your approval first.</p>
          <button className="btn" style={{ marginTop: 24 }} onClick={() => setSaved(false)}>
            Edit the setup
          </button>
        </div>
      </main>
    );
  }

  return (
    <main className="page" style={{ maxWidth: 640, margin: "0 auto" }}>
      <div className="wordmark" style={{ padding: 0 }}>Gazi</div>
      <header className="page-head" style={{ marginTop: 40, marginBottom: 8 }}>
        <div>
          <h1 className="title">Set up your campaign</h1>
          <p className="lede">Who sends the emails, who they go to, and how Gazi should write them.</p>
        </div>
      </header>

      <form className="form" onSubmit={submit} noValidate>
        <fieldset className="field">
          <legend>Email sender</legend>
          <div className="choice-row">
            <label className="choice">
              <input type="radio" name="sender" checked={sender === "instantly"} onChange={() => setSender("instantly")} />
              <span>
                <span className="row-name">Instantly</span>
                <span className="row-desc">A mailbox connected in Instantly</span>
              </span>
            </label>
            <label className="choice">
              <input type="radio" name="sender" checked={sender === "personal"} onChange={() => setSender("personal")} />
              <span>
                <span className="row-name">Personal</span>
                <span className="row-desc">One of your connected Gmail accounts</span>
              </span>
            </label>
          </div>
        </fieldset>

        {sender === "instantly" ? (
          <div className="field">
            <label htmlFor="b-instantly">Instantly email account</label>
            <input
              id="b-instantly"
              className="input"
              type="email"
              autoComplete="email"
              placeholder="name@yourcompany.com"
              value={instantlyAccount}
              onChange={(e) => setInstantlyAccount(e.target.value)}
            />
            <span className="hint">The sending mailbox exactly as it appears in Instantly.</span>
          </div>
        ) : (
          <div className="field">
            <label htmlFor="b-gmail">Gmail account</label>
            <select id="b-gmail" className="input select" value={gmail} onChange={(e) => setGmail(e.target.value)}>
              <option value="">Choose an account</option>
              {GMAIL_ACCOUNTS.map((a) => (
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

        <div className="field-row">
          <Pick id="b-supplier" label="Supplier" value={supplier} onChange={setSupplier} options={SUPPLIERS} />
          <Pick id="b-buyer" label="Buyer" value={buyer} onChange={setBuyer} options={BUYERS} />
          <Pick id="b-leads" label="Lead list" value={leadList} onChange={setLeadList} options={LEAD_LISTS} />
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
          <span className="hint">How Gazi should write: the angle, the tone, what to mention and what to avoid.</span>
        </div>

        <div className="field">
          <label htmlFor="b-example">Example</label>
          <textarea
            id="b-example"
            className="input textarea"
            rows={6}
            value={example}
            onChange={(e) => setExample(e.target.value)}
          />
          <span className="hint">Optional. An email you like, so Gazi can match its style.</span>
        </div>

        {error && (
          <p className="notice notice-error" role="alert">
            {error}
          </p>
        )}
        <div>
          <button className="btn btn-primary" type="submit">
            Save campaign setup
          </button>
        </div>
      </form>
    </main>
  );
}

function Pick(props: { id: string; label: string; value: string; onChange: (v: string) => void; options: string[] }) {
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
          <option key={o}>{o}</option>
        ))}
      </select>
    </div>
  );
}
