import { useEffect, useRef, useState } from "react";
import { Icon } from "@/components/Icon";
import { useWorkspace } from "@/lib/workspace";
import "./dot.css";

type Check = { at: Date; result: "reachable" | "unavailable" | "authorization" };
const labels = { reachable: "Server reachable", unavailable: "Check failed", authorization: "Authorization required" };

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
  const { toast } = useWorkspace();
  const url = new URL("/mcp", window.location.origin).href;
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
          <span className="dot-badge">Not connected</span>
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
        <div className="dot-note"><Icon name="shield" size={20} />
          <div><strong>Workspace access is off</strong>
            <p>Dot can’t read your records or send messages. An administrator must configure OAuth before you can authorize read-only access.</p>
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
