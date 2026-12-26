import { basePath } from "@/lib/base";
import { useEffect, useRef, useState } from "react";
import { Icon } from "@/components/Icon";
import { useWorkspace } from "@/lib/workspace";
import { supabase } from "@/lib/supabase";
import "./dot.css";

type Access = { connected: boolean; pending: string | null; workspace: string; since: number | null };
type Action = "approve" | "deny" | "disconnect";

async function accessRequest(action: Action | "status", workspace: string, pending?: string | null) {
  const session = (await supabase.auth.getSession()).data.session;
  if (!session) throw new Error("Sign in again.");
  const response = await fetch(`${basePath}/dot-oauth/access`, {
    method: "POST", redirect: "error", cache: "no-store",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${session.access_token}` },
    body: JSON.stringify({ action, workspace, pending }),
  });
  if (!response.ok) throw new Error("Access request failed");
  return response.json();
}

type Check = { at: Date; result: "reachable" | "unavailable" | "authorization" };
const labels = { reachable: "Server reachable", unavailable: "Check failed", authorization: "Server reachable · OAuth protected" };

async function probe(url: string, signal: AbortSignal): Promise<Check["result"]> {
  const response = await fetch(url, {
    method: "POST", credentials: "omit", redirect: "error", signal,
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  if (response.status === 401) return "authorization";
  if (!response.ok) return "unavailable";
  const body = await response.json();
  return body?.jsonrpc === "2.0" && body.id === 1 && Array.isArray(body.result?.tools)
    ? "reachable" : "unavailable";
}

export function DotSettings() {
  const { toast, active } = useWorkspace();
  const workspace = active!.tenant_id;
  const [access, setAccess] = useState<Access | null>(null);
  const [failed, setFailed] = useState(false);
  const [working, setWorking] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const url = new URL(`${basePath}/mcp`, window.location.origin).href;
  const [checks, setChecks] = useState<Check[]>([]);
  const [busy, setBusy] = useState(true);
  const input = useRef<HTMLInputElement>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    let current = true;
    const timer = setTimeout(() => controller.abort(), 8000);
    probe(url, controller.signal).catch(() => "unavailable" as const).then(result => {
      clearTimeout(timer);
      if (!current) return;
      setChecks(previous => [{ at: new Date(), result }, ...previous].slice(0, 5));
      setBusy(false);
    });
    return () => { current = false; clearTimeout(timer); controller.abort(); };
  }, [attempt, url]);

  useEffect(() => {
    let current = true;
    async function refresh() {
      try {
        const data: Access = await accessRequest("status", workspace);
        if (data.workspace !== workspace || typeof data.connected !== "boolean") throw new Error();
        if (current) { setAccess(data); setFailed(false); }
      } catch {
        if (current) { setFailed(true); setAccess(null); }
      }
    }
    void refresh();
    window.addEventListener("focus", refresh);
    return () => { current = false; window.removeEventListener("focus", refresh); };
  }, [workspace, attempt]);

  async function decide(action: Action) {
    setWorking(true);
    try {
      const result = await accessRequest(action, workspace, access?.pending);
      if (action === "disconnect") {
        setAccess(null);
        setConfirm(false);
        setBusy(true);
        setAttempt(n => n + 1);
        toast("Dot access revoked");
        return;
      }
      const target = new URL(result.redirect);
      if (target.origin !== "https://chatgpt.com" || !target.pathname.startsWith("/connector/oauth/")) throw new Error();
      window.location.assign(target.href);
    } catch {
      toast("Couldn’t update access. Start the connection again in ChatGPT.", "error");
      setBusy(true);
      setAttempt(n => n + 1);
    } finally { setWorking(false); }
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(url);
      toast("MCP server URL copied");
    } catch {
      input.current?.select();
      toast("Copy the selected URL manually.", "error");
    }
  }

  const latest = checks[0];
  return (
    <div className="dot-settings">
      <section className="section">
        <div className="dot-head">
          <span className="dot-mark"><Icon name="plug" size={23} /></span>
          <div><h2 className="section-title">Dot connection</h2>
            <p className="row-desc">Connect your personal assistant to GaziAI.</p>
          </div>
          <span className="dot-badge" data-connected={access?.connected}>
            {failed ? "Status unavailable" : !access ? "Checking…" : access.connected ? "Connected" : "Not connected"}
          </span>
        </div>
        <label className="row-name" htmlFor="dot-endpoint">MCP server URL</label>
        <div className="dot-copy">
          <input className="input" id="dot-endpoint" readOnly ref={input} value={url} onFocus={e => e.target.select()} />
          <button type="button" className="btn" onClick={copy}>Copy URL</button>
        </div>
        <div className="dot-test">
          <button className="btn btn-primary" disabled={busy} onClick={() => { setBusy(true); setAttempt(n => n + 1); }}>
            <Icon name="refresh" />{busy ? "Checking…" : "Test connection"}
          </button>
          <span role="status" className="dot-result" data-state={busy ? "" : latest?.result}>
            {!busy && latest && <><Icon name={latest.result === "reachable" ? "check" : "help"} />
              {labels[latest.result]} · {latest.at.toLocaleTimeString()}</>}
          </span>
        </div>
        {!busy && latest?.result === "unavailable" && <p className="row-desc">The server didn’t return a valid response. Check your network and try again.</p>}
        {access?.pending && (
          <div className="dot-consent">
            <h3 className="section-title">Allow ChatGPT to read {active?.name}?</h3>
            <p>Only approve if you started this connection in ChatGPT. Dot will be able to read buyer company names, campaign activity, inbox items and excerpts from customer replies for this entire workspace.</p>
            <p>Access lasts up to 30 days. Dot cannot send messages, edit records or approve prices. You can revoke access here at any time.</p>
            {access.connected && <p>Approving replaces your existing connection.</p>}
            <div className="dot-test">
              <button className="btn btn-primary" disabled={working} onClick={() => decide("approve")}>Allow read-only access</button>
              <button className="btn" disabled={working} onClick={() => decide("deny")}>Deny</button>
            </div>
          </div>
        )}
        <div className="dot-note"><Icon name="shield" size={20} />
          <div>
            {failed ? <><strong>Couldn’t verify your access</strong><p>Use Test connection to retry. No permissions have changed.</p></>
            : access?.connected ? <>
              <strong>Read-only access</strong>
              <p>ChatGPT can read buyer history, inbox items and reply excerpts. Sending and edits are blocked.</p>
              {access.since && <p>Authorized on {new Date(access.since * 1000).toLocaleDateString()} for up to 30 days.</p>}
              {confirm ? <>
                <p>Revoke this connection and stop future reads?</p>
                <div className="dot-test">
                  <button className="btn" disabled={working} onClick={() => decide("disconnect")}>Revoke access</button>
                  <button className="btn" disabled={working} onClick={() => setConfirm(false)}>Cancel</button>
                </div>
              </> : <button className="btn" onClick={() => setConfirm(true)}>Disconnect Dot</button>}
            </> : access ? <>
              <strong>Workspace access is off</strong>
              {!access.pending && <p>Copy the URL above. In ChatGPT, open Plugins, select + and choose Add custom MCP server. Choose OAuth and start the connection. You’ll return here to approve access.</p>}
            </> : <strong>Checking workspace access…</strong>}
          </div>
        </div>
      </section>
      <section className="section">
        <h2 className="section-title">Monitoring</h2>
        <div className="dot-line"><Icon name="calendar" /><div><strong>Daily briefing</strong>
          <p className="row-desc">New buyers, unanswered replies and overdue follow-ups</p></div><span>Off</span></div>
        <div className="dot-line"><Icon name="bell" /><div><strong>Instant alerts</strong>
          <p className="row-desc">Pricing requests, sample requests and delivery failures</p></div><span>Off</span></div>
        <p className="row-desc">Scheduling and alerts are unavailable in this release.</p>
      </section>
      <details className="section">
        <summary>Recent connection checks ({checks.length})</summary>
        <p className="row-desc">Up to five server checks since you opened this tab.</p>
        {checks.map(({ at, result }) => <div className="dot-line" key={at.getTime()}>
          <Icon name="refresh" />{labels[result]}<time dateTime={at.toISOString()}>{at.toLocaleTimeString()}</time>
        </div>)}
      </details>
    </div>
  );
}
