"use client";

import { useEffect, useRef, useState } from "react";

import { EmailPreview } from "@/components/EmailPreview";
import { api, apiStream, errorMessage, type AiSettings, type Campaign, type LeadPage } from "@/lib/api";
import { useWorkspace } from "@/lib/workspace";

type ExampleEvent =
  | { type: "status"; status: string }
  | { type: "delta"; field: "subject" | "body"; text: string }
  | { type: "retry"; problems: string[] }
  | { type: "done"; subject: string; body: string; findings: { fact: string; source: string }[] }
  | { type: "error"; error_code: string; detail: string };

/** The client-page example writer inside a campaign: write, ask for changes (every draft kept), choose the final
 * email. The saved final email and instructions guide how Gazi writes every buyer's messages. */
export function CampaignExample({ campaign, onSaved }: { campaign: Campaign; onSaved: (c: Campaign) => void }) {
  const { can, toast } = useWorkspace();
  const [prompt, setPrompt] = useState(campaign.example_instructions ?? "");
  const [leads, setLeads] = useState<{ id: string; label: string }[]>([]);
  const [leadId, setLeadId] = useState("");
  const [models, setModels] = useState<string[]>([]);
  const [model, setModel] = useState("");
  const [research, setResearch] = useState(false);
  const [draft, setDraft] = useState("");
  const [versions, setVersions] = useState<string[]>(campaign.example_versions ?? []);
  const [revisions, setRevisions] = useState<string[]>([]);
  const [changes, setChanges] = useState("");
  const [final, setFinal] = useState(campaign.example_email ?? "");
  const [stream, setStream] = useState<AbortController | null>(null);
  const [searching, setSearching] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const editable = can("member");

  useEffect(() => {
    api<LeadPage>(`/v1/leads?campaign_id=${campaign.id}&limit=50&offset=0`)
      .then((page) =>
        setLeads(
          page.items.map((l) => ({
            id: l.id,
            label: [[l.first_name, l.last_name].filter(Boolean).join(" "), l.company].filter(Boolean).join(", ") || l.email,
          })),
        ),
      )
      .catch(() => setLeads([]));
    api<AiSettings>("/v1/workspace/ai-settings")
      .then((s) => {
        setModels(s.available_models);
        setModel(s.writing_model);
      })
      .catch(() => setModels([]));
  }, [campaign.id]);

  async function write(revise: boolean) {
    const controller = new AbortController();
    const before = draftRef.current;
    let subject = "";
    let body = "";
    let finished = false;
    setStream(controller);
    setProblem(null);
    setSearching(false);
    try {
      await apiStream(
        `/v1/campaigns/${campaign.id}/example/stream`,
        {
          method: "POST",
          signal: controller.signal,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            prompt: prompt.trim(),
            lead_id: leadId || null,
            research,
            model: model || null,
            ...(revise ? { previous: before, changes: changes.trim() } : {}),
          }),
        },
        (event) => {
          const e = event as ExampleEvent;
          if (e.type === "status") setSearching(e.status === "searching");
          else if (e.type === "delta") {
            setSearching(false);
            if (e.field === "subject") subject += e.text;
            else body += e.text;
            setDraft(`Subject: ${subject}\n\n${body}`);
          } else if (e.type === "retry") {
            subject = "";
            body = "";
            setDraft("");
            setProblem(`Fixing the draft: ${e.problems.join("; ")}`);
          } else if (e.type === "done") {
            finished = true;
            const text = `Subject: ${e.subject}\n\n${e.body}`;
            setDraft(text);
            setProblem(null);
            setVersions((v) => [...v, text]);
            setFinal((f) => f || text); // the first draft starts the final email
            if (revise) {
              setRevisions((r) => [...r, changes.trim()]);
              setChanges("");
            }
          } else setProblem(e.detail);
        },
      );
      if (!finished) setDraft(before); // stopped or failed: keep the last good draft
    } catch (e) {
      setDraft(before);
      if (!controller.signal.aborted) setProblem(errorMessage(e));
    } finally {
      setStream(null);
      setSearching(false);
    }
  }

  async function save() {
    setSaving(true);
    try {
      const saved = await api<Campaign>(`/v1/campaigns/${campaign.id}`, {
        method: "PATCH",
        body: JSON.stringify({
          example_instructions: prompt.trim() || null,
          example_email: final.trim() || null,
          example_versions: versions.slice(-30),
        }),
      });
      onSaved(saved);
      toast("Example saved. Gazi writes every buyer's messages in its style.");
    } catch (e) {
      toast(errorMessage(e), "error");
    } finally {
      setSaving(false);
    }
  }

  const busy = stream !== null;
  return (
    <div className="example-tab">
      <div className="example-grid">
        <section className="section-stack">
          <div className="field">
            <label htmlFor="ex-prompt">How should the email read?</label>
            <textarea
              id="ex-prompt"
              className="input textarea"
              rows={5}
              maxLength={4000}
              placeholder="e.g. Offer our certified organic turmeric. Friendly, under 100 words, end with a question about a sample."
              value={prompt}
              disabled={!editable}
              onChange={(e) => setPrompt(e.target.value)}
            />
            <span className="hint">Your words are the only writing instructions Gazi follows, here and for every buyer.</span>
          </div>
          <div className="field-row">
            <div className="field">
              <label htmlFor="ex-lead">Write it for</label>
              <select id="ex-lead" className="input select" value={leadId} onChange={(e) => setLeadId(e.target.value)}>
                <option value="">A typical buyer</option>
                {leads.map((l) => (
                  <option key={l.id} value={l.id}>
                    {l.label}
                  </option>
                ))}
              </select>
            </div>
            <div className="field">
              <label htmlFor="ex-model">AI model</label>
              <select id="ex-model" className="input select" value={model} onChange={(e) => setModel(e.target.value)}>
                <optgroup label="OpenAI">
                  {models.map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                </optgroup>
                <optgroup label="Google Gemini">
                  <option disabled>Coming soon</option>
                </optgroup>
                <optgroup label="Anthropic Claude">
                  <option disabled>Coming soon</option>
                </optgroup>
              </select>
            </div>
          </div>
          <label className="check">
            <input type="checkbox" checked={research} onChange={(e) => setResearch(e.target.checked)} />
            <span>Research online first (facts about the buyer from the web)</span>
          </label>
          {busy ? (
            <button type="button" className="btn btn-block" onClick={() => stream?.abort()}>
              {searching ? "Searching the web… Stop" : "Writing… Stop"}
            </button>
          ) : (
            <button
              type="button"
              className={draft ? "btn btn-block" : "btn btn-primary btn-block"}
              disabled={!editable || !prompt.trim()}
              onClick={() => void write(false)}
            >
              {draft ? "Write a new one" : "Write the example"}
            </button>
          )}
          <label htmlFor="ex-draft" className="sr-only">
            Latest draft
          </label>
          <textarea id="ex-draft" className="input textarea letter-box" rows={12} readOnly value={draft} placeholder="The draft appears here as Gazi writes it." />
          {problem && (
            <p className="hint" role="alert" style={{ color: "var(--danger)" }}>
              {problem}
            </p>
          )}
          {draft.trim() && (
            <div className="field">
              <label htmlFor="ex-changes">Change something</label>
              <div className="inline-form">
                <input
                  id="ex-changes"
                  className="input"
                  maxLength={2000}
                  placeholder="e.g. Shorter, and mention the organic certificate"
                  value={changes}
                  onChange={(e) => setChanges(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && changes.trim() && !busy) void write(true);
                  }}
                />
                <button type="button" className="btn" disabled={busy || !changes.trim()} onClick={() => void write(true)}>
                  Rewrite
                </button>
              </div>
            </div>
          )}
          {revisions.length > 0 && (
            <div className="field">
              <span className="row-name">Changes so far</span>
              <ol className="changes">
                {revisions.map((r, i) => (
                  <li key={i}>{r}</li>
                ))}
              </ol>
            </div>
          )}
        </section>

        <section className="section-stack">
          <span className="row-name">Versions</span>
          {versions.length === 0 ? (
            <p className="muted small">Every finished draft is kept here, so nothing is lost when you ask for changes.</p>
          ) : (
            <ol className="versions">
              {versions.map((v, i) => (
                <li key={i}>
                  <details open={i === versions.length - 1}>
                    <summary>Version {i + 1}</summary>
                    <div className="version-text">{v}</div>
                    <div className="inline-form">
                      <button type="button" className="btn" onClick={() => setFinal(v)}>
                        Use as final email
                      </button>
                      <button type="button" className="btn btn-quiet" onClick={() => void navigator.clipboard.writeText(v)}>
                        Copy
                      </button>
                    </div>
                  </details>
                </li>
              ))}
            </ol>
          )}
        </section>
      </div>

      <div className="example-grid">
        <section className="section-stack">
          <label htmlFor="ex-final" className="row-name">
            Final email
          </label>
          <textarea
            id="ex-final"
            className="input textarea"
            rows={12}
            value={final}
            disabled={!editable}
            onChange={(e) => setFinal(e.target.value)}
            placeholder="Choose a version with Use as final email, or write it here."
          />
          <span className="hint">
            Gazi matches this email&apos;s tone, length and structure when it writes each buyer&apos;s messages, with that
            buyer&apos;s own details.
          </span>
        </section>
        <section className="section-stack">
          <span className="row-name">How the buyer sees it</span>
          <EmailPreview
            text={final}
            banners={campaign.banner_url ? [{ src: campaign.banner_url, alt: "Banner" }] : []}
            position={campaign.banner_position}
            signature=""
          />
          <span className="hint">The sender&apos;s signature is added under it when it&apos;s sent.</span>
        </section>
      </div>

      {editable && (
        <div className="inline-form">
          <button type="button" className="btn btn-primary" disabled={saving || busy} onClick={() => void save()}>
            {saving ? "Saving…" : "Save example"}
          </button>
          <span className="muted small">Saves the instructions, every version and the final email with the campaign.</span>
        </div>
      )}
    </div>
  );
}
