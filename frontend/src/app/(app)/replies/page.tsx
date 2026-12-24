"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useRef, useState } from "react";

import { Icon } from "@/components/Icon";
import { SkeletonRows } from "@/components/Skeleton";

import { api, apiStream, errorMessage, type Intent, type Reply, type ReplyPage } from "@/lib/api";
import { useWorkspace } from "@/lib/workspace";
import { useInbox } from "@/lib/workspace-data";

type View = "waiting" | "scheduled" | "sent" | "all";

const VIEWS: { key: View; label: string }[] = [
  { key: "waiting", label: "To answer" },
  { key: "scheduled", label: "Scheduled" },
  { key: "sent", label: "Sent" },
  { key: "all", label: "All" },
];

const INTENT_LABEL: Record<Intent, string> = {
  interested: "Interested",
  question: "Question",
  not_interested: "Not interested",
  referral: "Referral",
  out_of_office: "Out of office",
  unsubscribe: "Unsubscribe",
  bounce: "Bounce",
  other: "Other",
};

function when(iso: string): string {
  const date = new Date(iso);
  const sameDay = date.toDateString() === new Date().toDateString();
  return sameDay
    ? date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })
    : date.toLocaleDateString(undefined, { day: "numeric", month: "short" });
}

export default function RepliesPage() {
  return (
    <div className="page page-wide">
      <header className="page-head">
        <div>
          <h1 className="title">Replies</h1>
          <p className="lede">Review buyer messages, check their intent and approve suggested replies.</p>
        </div>
        <Link href="/campaigns" className="btn"><Icon name="campaign" />Campaigns</Link>
      </header>
      <Suspense fallback={<SkeletonRows />}><RepliesDesk /></Suspense>
    </div>
  );
}

function RepliesDesk() {
  const requested = useSearchParams().get("reply");
  const [view, setView] = useState<View>("waiting");
  const [page, setPage] = useState<ReplyPage | null>(null);
  const [selected, setSelected] = useState<string | null>(requested);
  const [error, setError] = useState<string | null>(null);
  const request = useRef(0);
  const { refresh: refreshInbox } = useInbox();

  const load = useCallback(async () => {
    const id = ++request.current;
    try {
      const next = await api<ReplyPage>(`/v1/replies?view=${view}&limit=100`);
      if (id !== request.current) return;
      setError(null);
      setPage(next);
      setSelected((current) => (current && next.items.some((r) => r.id === current) ? current : next.items[0]?.id ?? null));
    } catch (e) {
      if (id === request.current) setError(errorMessage(e));
    }
  }, [view]);

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => void load(), 20_000);
    return () => window.clearInterval(timer);
  }, [load]);

  const reply = page?.items.find((r) => r.id === selected);
  const hasItems = Boolean(page?.items.length);
  const empty = {
    waiting: ["You’re all caught up", "Buyer messages that need your review will appear here."],
    scheduled: ["No replies scheduled", "Replies waiting for their send time will appear here."],
    sent: ["No sent replies yet", "Review your responses here after they’re sent."],
    all: ["No messages yet", "Buyer conversations will appear here when someone replies to a campaign."],
  }[view];

  return (
    <div className={`desk${hasItems ? "" : " desk-single"}`}>
      <aside className="desk-list" aria-label="Replies">
        <div className="tabs tabs-compact" role="tablist" aria-label="Filter replies">
          {VIEWS.map((v) => (
            <button key={v.key} role="tab" type="button" className="tab" aria-selected={view === v.key} onClick={() => {
              if (v.key === view) return;
              setSelected(null);
              setPage(null);
              setError(null);
              setView(v.key);
            }}>
              {v.label}
              {v.key === "waiting" && page && page.waiting > 0 && <span className="tab-count num">{page.waiting}</span>}
            </button>
          ))}
        </div>
        {error && <p className="notice notice-error">{error} <button className="link-button" onClick={() => void load()}>Try again</button></p>}
        {!page && !error && <SkeletonRows rows={3} />}
        {page && !hasItems && (
          <div className="desk-empty">
            <span className="icon-tile"><Icon name="inbox" size={22} /></span>
            <h2 className="section-title">{empty[0]}</h2>
            <p className="muted">{empty[1]}</p>
            {view === "waiting" && <button type="button" className="btn" onClick={() => { setPage(null); setView("all"); }}>View all replies</button>}
          </div>
        )}
        <ul className="reply-list">
          {page?.items.map((r) => (
            <li key={r.id}>
              <button type="button" className="reply-item" aria-current={r.id === selected} onClick={() => setSelected(r.id)}>
                <span className="reply-item-top">
                  <strong>{r.lead_company || r.lead_name || r.lead_email || "Unknown sender"}</strong>
                  <time dateTime={r.received_at} className="num">{when(r.received_at)}</time>
                </span>
                <span className="reply-snippet">{(r.inbound_body ?? "").slice(0, 120)}</span>
                {r.intent && <span className="badge">{INTENT_LABEL[r.intent]}</span>}
              </button>
            </li>
          ))}
        </ul>
      </aside>
      {reply && (
        <section className="desk-thread" aria-label="Conversation">
          <Thread key={reply.id} reply={reply} onChanged={async () => { await load(); refreshInbox(); }} />
        </section>
      )}
    </div>
  );
}

type RedraftEvent =
  | { type: "delta"; text: string }
  | { type: "done"; status: string; problems: string[]; draft_body: string | null; auto_send: boolean }
  | { type: "error"; error_code: string; detail: string };

function linkNote(intent: Intent | null): string {
  if (intent === "interested") return "Gazi adds your booking link (and the campaign link, if set) when it sends.";
  if (intent === "question") return "Gazi adds the campaign's link for interested buyers, if set, when it sends.";
  return "No link is added: links only go to buyers who are interested or ask a question.";
}

function Thread({ reply, onChanged }: { reply: Reply; onChanged: () => Promise<void> }) {
  const { can, toast } = useWorkspace();
  const [draft, setDraft] = useState(reply.draft_body ?? "");
  const [intent, setIntent] = useState<Intent | null>(reply.intent);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [showOurs, setShowOurs] = useState(false);
  const [stream, setStream] = useState<AbortController | null>(null); // a Redraft that is typing out
  const [guardProblems, setGuardProblems] = useState<string[]>([]);
  const editable = can("member") && !["sent", "drafted"].includes(reply.status);
  const dirty = draft !== (reply.draft_body ?? "") || intent !== reply.intent;

  async function call(path: string, init: RequestInit, message: string) {
    setBusy(true);
    setProblem(null);
    try {
      await api(path, init);
      toast(message);
      await onChanged();
    } catch (e) {
      setProblem(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  // Redraft: the new draft types out live. Stop aborts it; nothing is saved unless it finishes.
  async function redraftLive() {
    const controller = new AbortController();
    setStream(controller);
    setProblem(null);
    setGuardProblems([]);
    setDraft("");
    let text = "";
    try {
      await apiStream(`/v1/replies/${reply.id}/redraft/stream`, { method: "POST", signal: controller.signal }, (event) => {
        const e = event as RedraftEvent;
        if (e.type === "delta") {
          text += e.text;
          setDraft(text);
        } else if (e.type === "done") {
          setGuardProblems(e.problems);
          toast(e.problems.length ? "Drafted: check it before sending" : "Drafted again");
        } else {
          setProblem(e.detail);
        }
      });
      await onChanged();
    } catch (e) {
      if (controller.signal.aborted) {
        setDraft(reply.draft_body ?? "");
        toast("Stopped. The draft wasn't changed.");
      } else {
        setDraft(reply.draft_body ?? "");
        setProblem(errorMessage(e));
      }
    } finally {
      setStream(null);
    }
  }

  async function saveThenSend() {
    if (dirty) {
      setBusy(true);
      try {
        await api(`/v1/replies/${reply.id}`, {
          method: "PATCH",
          body: JSON.stringify({ ...(intent !== reply.intent ? { intent } : {}), ...(draft !== (reply.draft_body ?? "") ? { draft_body: draft } : {}) }),
        });
      } catch (e) {
        setProblem(errorMessage(e));
        setBusy(false);
        return;
      }
    }
    await call(`/v1/replies/${reply.id}/send`, { method: "POST" }, "Sending");
  }

  return (
    <article className="thread-view">
      <header className="thread-view-head">
        <div>
          <h2 className="section-title">{reply.lead_name ?? reply.lead_email ?? "Unknown sender"}</h2>
          <p className="muted small">
            {[reply.lead_company, reply.lead_name && reply.lead_email].filter(Boolean).join(" · ")}
          </p>
          {reply.campaign_id && <Link href={`/campaigns/${reply.campaign_id}`} className="text-link">
            {reply.campaign_name ?? "View campaign"}
          </Link>}
        </div>
        {reply.intent && <span className={`badge intent-${reply.intent}`}>{INTENT_LABEL[reply.intent]}</span>}
      </header>

      {reply.our_message && (
        <div className="ours">
          <button type="button" className="link-button small" onClick={() => setShowOurs((v) => !v)} aria-expanded={showOurs}>
            {showOurs ? "Hide our last message" : "Show our last message"}
          </button>
          {showOurs && <p className="letter letter-muted">{reply.our_message}</p>}
        </div>
      )}

      <div className="theirs">
        <p className="muted small">Received {new Date(reply.received_at).toLocaleString()}</p>
        <p className="letter">{reply.inbound_body}</p>
        {reply.rationale && (
          <p className="muted small">
            Gazi read this as {reply.intent ? INTENT_LABEL[reply.intent].toLowerCase() : "unclear"}
            {reply.confidence != null && ` (${Math.round(reply.confidence * 100)}% sure)`}: {reply.rationale}
          </p>
        )}
      </div>

      {reply.status === "sent" ? (
        <div className="draft">
          <p className="muted small">You replied, {reply.sent_at && new Date(reply.sent_at).toLocaleString()}</p>
          <p className="letter">{reply.final_body}</p>
        </div>
      ) : reply.status === "ignored" ? (
        <p className="notice notice-plain">Dismissed. Nothing was sent.</p>
      ) : (
        <div className="draft">
          <label className="draft-label" htmlFor="draft">
            {reply.draft_body && <Icon name="sparkles" />}
            {reply.status === "drafted" ? "Scheduled to send" : reply.draft_body ? "Suggested reply" : "Your reply"}
            {editable && reply.draft_body && <span>Review before sending</span>}
          </label>
          {reply.draft_body == null && reply.status !== "drafted" && (
            <p className="muted small">
              {["interested", "question", "referral", "not_interested"].includes(reply.intent ?? "")
                ? reply.error_code
                  ? "Gazi couldn't draft this one. Write it yourself, or try again."
                  : "Drafting…"
                : "No answer is drafted for this kind of reply. Write one if you'd like to answer."}
            </p>
          )}
          <textarea
            id="draft"
            className="input textarea letter-input"
            rows={8}
            value={draft}
            disabled={!editable || busy}
            readOnly={stream !== null}
            aria-busy={stream !== null}
            onChange={(e) => setDraft(e.target.value)}
          />
          <div className="draft-bar">
            <select
              className="input select select-small"
              aria-label="Intent"
              value={intent ?? ""}
              disabled={!editable || busy}
              onChange={(e) => setIntent((e.target.value || null) as Intent | null)}
            >
              <option value="">Unclassified</option>
              {Object.entries(INTENT_LABEL).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
            <span className="muted small">{linkNote(intent)}</span>
          </div>
          {problem && <p className="notice notice-error">{problem}</p>}
          {guardProblems.length > 0 && (
            <p className="notice notice-error">
              Gazi held this draft back: {guardProblems.join("; ")}. Edit it before sending, or redraft.
            </p>
          )}
          {editable && (
            <div className="inline-form">
              <button
                className="btn btn-primary"
                disabled={busy || stream !== null || !draft.trim()}
                onClick={() => void saveThenSend()}
              >
                {busy ? "Sending…" : "Send"}
              </button>
              {stream ? (
                <button className="btn btn-quiet" onClick={() => stream.abort()}>
                  Stop
                </button>
              ) : (
                reply.intent && (
                  <button className="btn btn-quiet" disabled={busy} onClick={() => void redraftLive()}>
                    Redraft
                  </button>
                )
              )}
              <button
                className="btn btn-quiet"
                disabled={busy || stream !== null}
                onClick={() => void call(`/v1/replies/${reply.id}/dismiss`, { method: "POST" }, "Dismissed")}
              >
                Dismiss
              </button>
            </div>
          )}
          {reply.status === "drafted" && (
            <p className="muted small">Gazi sends this shortly. To change it, dismiss it and write a new reply.</p>
          )}
        </div>
      )}
    </article>
  );
}
