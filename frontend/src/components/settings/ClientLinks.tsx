"use client";

import { basePath } from "@/lib/base";
import Link from "next/link";
import { useCallback, useEffect, useState, type FormEvent } from "react";

import { api, errorMessage, type Sender } from "@/lib/api";
import { supabase } from "@/lib/supabase";
import { useWorkspace } from "@/lib/workspace";

type Link = { id: string; name: string; token_prefix: string; revoked_at: string | null; created_at: string; submissions: number };
type Submission = {
  id: string;
  link_id: string;
  payload: Record<string, unknown>;
  files?: { id: string; name: string; size_bytes: number; purpose?: "reference" | "banner" | "signature"; url?: string | null }[];
  created_at: string;
};

export function ClientLinks() {
  const { toast } = useWorkspace();
  const [links, setLinks] = useState<Link[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [newUrl, setNewUrl] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [open, setOpen] = useState<{ id: string; items: Submission[] | null } | null>(null);

  const load = useCallback(async () => {
    try {
      setLinks(await api<Link[]>("/v1/brief-links"));
      setLoadError(null);
    } catch (e) {
      setLoadError(errorMessage(e));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function create(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    try {
      const created = await api<Link & { url_path: string }>("/v1/brief-links", {
        method: "POST",
        body: JSON.stringify({ name: name.trim() }),
      });
      setNewUrl(`${window.location.origin}${basePath}${created.url_path}`);
      setCopied(false);
      setName("");
      await load();
    } catch (e) {
      toast(errorMessage(e), "error");
    } finally {
      setBusy(false);
    }
  }

  async function revoke(link: Link) {
    if (!window.confirm(`Turn off the link for ${link.name}? It stops working straight away.`)) return;
    try {
      await api(`/v1/brief-links/${link.id}/revoke`, { method: "POST" });
      toast(`Turned off the link for ${link.name}`);
      await load();
    } catch (e) {
      toast(errorMessage(e), "error");
    }
  }

  async function show(link: Link) {
    if (open?.id === link.id) return setOpen(null);
    setOpen({ id: link.id, items: null });
    try {
      const items = await api<Submission[]>(`/v1/brief-submissions?link_id=${link.id}`);
      setOpen({ id: link.id, items });
    } catch (e) {
      setOpen(null);
      toast(errorMessage(e), "error");
    }
  }

  return (
    <section className="section">
      <div className="section-head">
        <h2 className="section-title">Client links</h2>
        <p className="muted small">
          A private link to the campaign setup page. Anyone with it can fill it in without signing in, and sees this
          workspace&apos;s HubSpot companies and lists.
        </p>
      </div>
      {loadError && <p className="notice notice-error">{loadError}</p>}

      <form className="row-panel" onSubmit={create} style={{ display: "flex", gap: 8, alignItems: "flex-end" }}>
        <div className="field" style={{ flex: 1 }}>
          <label htmlFor="cl-name">Client name</label>
          <input id="cl-name" className="input" value={name} maxLength={200} onChange={(e) => setName(e.target.value)} />
        </div>
        <button className="btn btn-primary" type="submit" disabled={busy || !name.trim()}>
          {busy ? "Creating…" : "Create link"}
        </button>
      </form>

      {newUrl && (
        <div className="row-panel">
          <div className="reveal" role="region" aria-label="New client link">
            <strong>Copy this now. Gazi won&apos;t show it again.</strong>
            <code>{newUrl}</code>
            <div className="actions" style={{ display: "flex", gap: 8 }}>
              <button
                className="btn"
                onClick={() => void navigator.clipboard.writeText(newUrl).then(() => setCopied(true))}
              >
                {copied ? "Link copied" : "Copy link"}
              </button>
              <button className="btn btn-quiet" onClick={() => setNewUrl(null)}>
                Done
              </button>
            </div>
          </div>
        </div>
      )}

      <div className="rows">
        {links?.length === 0 && <p className="muted small">No client links yet.</p>}
        {links?.map((link) => (
          <div className="row" key={link.id}>
            <div className="row-main">
              <div>
                <div className="row-name">{link.name}</div>
                <div className="row-status">
                  <span className={link.revoked_at ? "dot" : "dot dot-on"} aria-hidden="true" />
                  <span className={link.revoked_at ? "muted" : undefined}>
                    {link.revoked_at ? "Turned off" : "Active"}, <span className="num">{link.token_prefix}…</span>,{" "}
                    {link.submissions} {link.submissions === 1 ? "answer" : "answers"}
                  </span>
                </div>
              </div>
              <div className="row-actions">
                {link.submissions > 0 && (
                  <button className="btn btn-quiet" onClick={() => void show(link)}>
                    {open?.id === link.id ? "Hide answers" : "View answers"}
                  </button>
                )}
                {!link.revoked_at && (
                  <button className="btn btn-quiet btn-danger" onClick={() => void revoke(link)}>
                    Turn off
                  </button>
                )}
              </div>
            </div>
            {open?.id === link.id && (
              <div className="row-panel">
                {open.items === null ? (
                  <p className="muted small">Loading…</p>
                ) : (
                  open.items.map((s) => <Answer key={s.id} submission={s} />)
                )}
              </div>
            )}
          </div>
        ))}
      </div>
    </section>
  );
}

function Answer({ submission }: { submission: Submission }) {
  const p = submission.payload as {
    sender: string;
    sender_email?: string; // answers saved before multiple senders
    sender_emails?: string[];
    cc?: string | null;
    supplier: { name: string };
    buyer?: { name: string }; // answers saved before multiple buyers
    buyers?: { name: string }[];
    lead_list?: { name: string } | null;
    recipient_keys?: string[];
    prompt: string;
    example?: string | null;
    versions?: string[];
    banner_position?: string;
    has_signature?: boolean;
    model?: string | null;
  };
  return (
    <>
      {p.sender === "instantly" && (
        <Link className="btn btn-primary" href={`/campaigns/new?answers=${submission.id}`} style={{ marginBottom: 12 }}>
          Create campaign from these answers
        </Link>
      )}
    <dl className="facts" style={{ marginBottom: 16 }}>
      <dt>Sent</dt>
      <dd>{new Date(submission.created_at).toLocaleString()}</dd>
      <dt>Sender</dt>
      <dd>
        {(p.sender_emails ?? [p.sender_email]).join(", ")} ({p.sender === "instantly" ? "Instantly" : "Personal Gmail"})
      </dd>
      {p.cc && (
        <>
          <dt>Cc</dt>
          <dd>{p.cc}</dd>
        </>
      )}
      <dt>Supplier</dt>
      <dd>{p.supplier.name}</dd>
      <dt>Buyers</dt>
      <dd>{(p.buyers ?? (p.buyer ? [p.buyer] : [])).map((b) => b.name).join(", ")}</dd>
      <dt>Recipients</dt>
      <dd>{p.lead_list?.name ?? `${p.recipient_keys?.length ?? 0} selected contacts`}</dd>
      <dt>Prompt</dt>
      <dd style={{ whiteSpace: "pre-wrap" }}>{p.prompt}</dd>
      {p.model && (
        <>
          <dt>Model</dt>
          <dd>{p.model}</dd>
        </>
      )}
      {p.example && (
        <>
          <dt>Final email</dt>
          <dd style={{ whiteSpace: "pre-wrap" }}>{p.example}</dd>
        </>
      )}
      {p.versions && p.versions.length > 0 && (
        <>
          <dt>AI versions</dt>
          <dd>
            {p.versions.map((v, i) => (
              <details key={i}>
                <summary>Version {i + 1}</summary>
                <div style={{ whiteSpace: "pre-wrap" }}>{v}</div>
              </details>
            ))}
          </dd>
        </>
      )}
      {p.banner_position && (
        <>
          <dt>Banner position</dt>
          <dd>
            {{ top: "At the top", middle: "After the first paragraph", bottom: "Above the signature" }[
              p.banner_position
            ] ?? p.banner_position}
          </dd>
        </>
      )}
      {p.has_signature && (
        <>
          <dt>Signature</dt>
          <dd>
            Provided (stored encrypted). <SignatureToSender submissionId={submission.id} />
          </dd>
        </>
      )}
      {submission.files && submission.files.length > 0 && (
        <>
          <dt>Files</dt>
          <dd>
            {submission.files.map((f) => (
              <div key={f.id}>
                <button type="button" className="link-button" onClick={() => void download(f.id, f.name)}>
                  {f.name}
                </button>{" "}
                <span className="muted small">({Math.max(1, Math.round(f.size_bytes / 1024))} KB)</span>
                {f.purpose === "signature" && <span className="muted small"> · signature image</span>}
                {f.purpose === "banner" && f.url && (
                  <>
                    {" "}
                    <span className="muted small">· banner</span>{" "}
                    <button
                      type="button"
                      className="link-button small"
                      onClick={() =>
                        void navigator.clipboard
                          .writeText(`${window.location.origin}${basePath}${f.url}`)
                          .then(() => window.alert("Banner link copied. Paste it into the campaign's Banner image link."))
                      }
                    >
                      Copy banner link
                    </button>
                  </>
                )}
              </div>
            ))}
          </dd>
        </>
      )}
    </dl>
    </>
  );
}

// The API needs the signed-in user's token, so a plain link won't do: fetch the file, then save it.
async function download(fileId: string, name: string) {
  const { data } = await supabase.auth.getSession();
  const r = await fetch(`${basePath}/api/v1/brief-files/${fileId}`, {
    headers: data.session ? { authorization: `Bearer ${data.session.access_token}` } : {},
  });
  if (!r.ok) return window.alert("That file couldn't be downloaded. Try again.");
  const url = URL.createObjectURL(await r.blob());
  const a = Object.assign(document.createElement("a"), { href: url, download: name });
  a.click();
  URL.revokeObjectURL(url);
}

// The client's signature is never shown; an admin copies it onto a sender, whose signature launch adds to every email.
function SignatureToSender({ submissionId }: { submissionId: string }) {
  const { toast } = useWorkspace();
  const [senders, setSenders] = useState<Sender[] | null>(null);
  const [senderId, setSenderId] = useState("");
  const [busy, setBusy] = useState(false);

  async function open() {
    try {
      const list = await api<Sender[]>("/v1/sender-identities");
      setSenders(list);
      setSenderId(list[0]?.id ?? "");
    } catch (e) {
      toast(errorMessage(e), "error");
    }
  }

  async function copy() {
    setBusy(true);
    try {
      const s = await api<Sender>(`/v1/brief-submissions/${submissionId}/signature-to-sender`, {
        method: "POST",
        body: JSON.stringify({ sender_id: senderId }),
      });
      toast(`Signature saved on ${s.display_name}.`);
      setSenders(null);
    } catch (e) {
      toast(errorMessage(e), "error");
    } finally {
      setBusy(false);
    }
  }

  if (senders === null)
    return (
      <button className="btn btn-quiet" type="button" onClick={() => void open()}>
        Use as a sender&apos;s signature
      </button>
    );
  if (senders.length === 0) return <span className="muted small">Add a sender in Settings first.</span>;
  return (
    <span style={{ display: "inline-flex", gap: 8, alignItems: "center" }}>
      <label htmlFor={`sig-${submissionId}`} className="sr-only">
        Sender
      </label>
      <select id={`sig-${submissionId}`} className="input select" value={senderId} onChange={(e) => setSenderId(e.target.value)}>
        {senders.map((s) => (
          <option key={s.id} value={s.id}>
            {s.display_name}
            {s.has_signature ? " (replaces its signature)" : ""}
          </option>
        ))}
      </select>
      <button className="btn" type="button" disabled={busy || !senderId} onClick={() => void copy()}>
        Save signature
      </button>
    </span>
  );
}
