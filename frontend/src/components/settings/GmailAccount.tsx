"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { api, errorMessage } from "@/lib/api";

type Status = { configured: boolean; accounts: string[] };

export function GmailAccount({ value, onChoose }: { value?: string; onChoose?: (email: string) => void }) {
  const [status, setStatus] = useState<Status>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const cleanup = useRef<() => void>(() => {});
  const load = useCallback(async () => {
    const result = await api<Status>("/v1/gmail");
    setStatus(result);
    if (value && !result.accounts.includes(value)) onChoose?.("");
  }, [value, onChoose]);
  useEffect(() => {
    void load().catch(e => setError(errorMessage(e)));
    return () => cleanup.current();
  }, [load]);

  async function connect() {
    setError("");
    const popup = window.open("about:blank", "_blank", "width=530,height=700");
    if (!popup) return setError("Allow pop-ups to connect Gmail.");
    popup.opener = null;
    setBusy(true);
    try {
      const { state, url } = await api<{ state: string; url: string }>("/v1/gmail/connect", { method: "POST" });
      const channel = new BroadcastChannel("gmail-" + state);
      const timer = window.setTimeout(() => { cleanup.current(); setBusy(false); setError("Connection expired. Try again."); }, 600000);
      cleanup.current = () => { channel.close(); clearTimeout(timer); };
      channel.onmessage = async ({ data }) => {
        cleanup.current();
        try {
          if (!data?.code) throw new Error("Gmail connection cancelled.");
          const { email } = await api<{ email: string }>("/v1/gmail/complete", {
            method: "POST", body: JSON.stringify({ state, code: data.code }),
          });
          await load();
          onChoose?.(email);
        } catch (e) { setError(errorMessage(e)); }
        finally { setBusy(false); }
      };
      popup.location.href = url;
    } catch (e) {
      popup.close();
      setError(errorMessage(e));
      setBusy(false);
    }
  }

  async function disconnect(email: string) {
    if (!confirm("Disconnect " + email + " and pause its active campaigns?")) return;
    try {
      await api("/v1/gmail?email=" + encodeURIComponent(email), { method: "DELETE" });
      await load();
    } catch (e) { setError(errorMessage(e)); }
  }

  return <div className="gz-field">
    <strong>Personal Gmail</strong>
    <p className="muted small">Send directly from your mailbox. GaziAI checks campaign thread headers for replies and stops follow-ups. Read replies in Gmail.</p>
    {error && <p className="notice notice-error" role="alert">{error}</p>}
    {status && !status.configured && <p className="notice">Google sign-in needs to be configured by the server administrator.</p>}
    {status?.configured && <>
      {onChoose ? <select className="gz-input" aria-label="Gmail account" value={value} onChange={e => onChoose(e.target.value)}>
        <option value="">Choose your Gmail account</option>
        {status.accounts.map(email => <option key={email}>{email}</option>)}
      </select> : status.accounts.map(email => <div key={email} className="row-main">
        <span>{email}</span> <button type="button" className="btn btn-quiet" onClick={() => disconnect(email)}>Disconnect</button>
      </div>)}
      <button type="button" className="btn" onClick={busy ? () => { cleanup.current(); setBusy(false); } : connect}>
        {busy ? "Cancel connection" : "Connect Gmail"}
      </button>
    </>}
  </div>;
}
