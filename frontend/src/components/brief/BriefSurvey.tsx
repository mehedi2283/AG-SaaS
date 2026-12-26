"use client";

import { VersionCopy, VersionText } from "./VersionCopy";
import { basePath } from "@/lib/base";
import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";

import { FindBuyers, type BuyersClient } from "@/components/buyers/FindBuyers";
import { EmailPreview } from "@/components/EmailPreview";
import { GaziLogo } from "@/components/GaziLogo";
import { api, errorMessage, readEvents } from "@/lib/api";

type Recipient = { key: string; email: string; firstname: string; lastname: string; company_ids: string };
type Sender = "instantly" | "personal";
type Choice = { id: string; name: string };
type BuyerOption = Choice & { supplier_ids?: string[] };
type Options = {
  workspace: string;
  hubspot_connected: boolean;
  companies: Choice[];
  suppliers: Choice[];
  buyers: BuyerOption[];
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
  return fetch(`${basePath}/api/public/brief/${path}`, {
    ...init,
    headers: { "content-type": "application/json" },
  });
}

async function problem(r: Response): Promise<string> {
  const body = (await r.json().catch(() => null)) as { detail?: string } | null;
  return body?.detail ?? `Something went wrong (${r.status}). Try again.`;
}

type CampaignSetup = {
  name: string;
  setName: (name: string) => void;
  delivery: (save: () => Promise<string>, back?: () => void) => ReactNode;
};

type SurveyProps = { token: string; campaign?: never } | { campaign: CampaignSetup; token?: never };

// Public links use the original seven questions. In the app, the audience is one screen and delivery is last.
export function BriefSurvey({ token: publicToken, campaign }: SurveyProps) {
  const embedded = !!campaign;
  const [token, setToken] = useState(publicToken ?? "");
  const [attempt, setAttempt] = useState(0);
  const [submissionId, setSubmissionId] = useState("");
  const linkRequest = useRef<Promise<string> | null>(null);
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
  const [contacts, setContacts] = useState<Recipient[] | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [contactError, setContactError] = useState("");
  const [refresh, setRefresh] = useState(0);
  function changeBuyers(ids: string[]) {
    setSelected([]);
    setContacts(null);
    setContactError("");
    setBuyers(ids);
  }
  useEffect(() => {
    if (!embedded || !buyers.length) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      api<Recipient[]>("/v1/brief-links/buyer-contacts", {
        method: "POST", body: JSON.stringify({ buyers }), signal: controller.signal,
      }).then((rows) => {
        if (!controller.signal.aborted) setContacts(rows);
      }).catch((err) => {
        if (!controller.signal.aborted) setContactError(errorMessage(err));
      });
    }, 250);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [buyers, embedded, refresh]);
  const [leadList, setLeadList] = useState("");
  const [prompt, setPrompt] = useState("");
  const [example, setExample] = useState(""); // the AI's latest draft (types out live)
  const [versions, setVersions] = useState<string[]>([]); // every finished AI draft: Version 1, 2, 3...
  const [compare, setCompare] = useState(false);
  const [left, setLeft] = useState(0);
  const [activeVersion, setActiveVersion] = useState(0);
  const [versionInfo, setVersionInfo] = useState<{ context: string; note: string; sources: typeof findings }[]>([]);
  const [inspector, setInspector] = useState("Versions");
  const [finalEmail, setFinalEmail] = useState(""); // what is saved and sent: a chosen version, edited freely
  const [logo, setLogo] = useState<{ id: string; url: string; name: string } | null>(null);
  const [logoError, setLogoError] = useState("");
  useEffect(() => () => { if (logo) URL.revokeObjectURL(logo.url); }, [logo]);

  async function addLogo(file: File) {
    setLogoError("");
    if (!["image/png", "image/jpeg"].includes(file.type) || !file.size || file.size > MB) {
      setLogoError("Choose a PNG or JPEG image up to 1 MB.");
      return;
    }
    setUploading(true);
    const url = URL.createObjectURL(file);
    try {
      const image = new Image();
      image.src = url;
      await image.decode();
      const query = new URLSearchParams({ purpose: "signature", name: file.name });
      const result = await fetch(`${basePath}/api/public/brief/${encodeURIComponent(token)}/files?${query}`, {
        method: "POST", body: file, headers: { "content-type": file.type },
      });
      if (!result.ok) throw new Error(await problem(result));
      const saved = (await result.json()) as { id: string };
      setLogo({ id: saved.id, name: file.name, url });
    } catch (err) {
      URL.revokeObjectURL(url);
      setLogoError(err instanceof Error && !(err instanceof DOMException) ? err.message : "Could not load that image. Try another PNG or JPEG.");
    } finally {
      setUploading(false);
    }
  }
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
  // In-app audience combines the first three public questions and advances directly to instructions.
  const first = embedded ? 2 : 0;
  const [step, setStep] = useState(first);
  const progress = useRef<HTMLElement>(null);
  const [maxStep, setMaxStep] = useState(first);
  const [attachOn, setAttachOn] = useState(false);
  const [buyersNotice, setBuyersNotice] = useState<{ message: string; tone: "done" | "error" } | null>(null);
  // Find buyers through this link: the API scopes every search to the link that started it.
  const buyersClient = useMemo<BuyersClient>(() => {
    const send = async <T,>(path: string, init?: RequestInit): Promise<T> => {
      const r = await fetch(`${basePath}/api/public/brief/${encodeURIComponent(token)}/buyer-searches${path}`, init);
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
        const r = await fetch(`${basePath}/api/public/brief/${encodeURIComponent(token)}/buyer-searches${path}`, {
          method: "DELETE",
        });
        if (!r.ok) throw new Error(await problem(r));
      },
    };
  }, [token]);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    async function load() {
      // Issuing another link revokes the previous one. Reuse the request across Strict Mode effect replays.
      if (embedded) {
        linkRequest.current ??= api<{ url_path: string }>("/v1/brief-links/in-app", { method: "POST" })
          .then((link) => link.url_path.replace("/brief/", ""));
      }
      const key = publicToken ?? (await linkRequest.current);
      if (signal.aborted) return;
      if (!key) throw new Error("Couldn't open the campaign setup. Try again.");
      const r = await call(encodeURIComponent(key), { signal });
      if (r.status === 404) {
        throw new Error(embedded ? "This setup expired. Try again." : "This link doesn't work any more. Ask for a new one.");
      }
      if (!r.ok) throw new Error(await problem(r));
      const data = (await r.json()) as Options;
      if (!signal.aborted) {
        setToken(key);
        setOptions(data);
      }
    }
    void load().catch((e) => {
      if (!signal.aborted) setLoadError(e instanceof TypeError ? "Check your connection and try again." : errorMessage(e));
    });
    return () => controller.abort();
  }, [publicToken, embedded, attempt]);

  function retry() {
    linkRequest.current = null;
    setLoadError(null);
    setSupplier("");
    changeBuyers([]);
    setLeadList("");
    setOptions(null);
    setAttempt((n) => n + 1);
  }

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
        const r = await fetch(`${basePath}/api/public/brief/${encodeURIComponent(token)}/files?${query}`, {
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
  const selectedDraft = versions[activeVersion] ?? example;
  const selectedValid = versionInfo[activeVersion]?.context === current;
  const exampleReady = embedded ? selectedValid && !!selectedDraft.trim() : Boolean(example.trim()) && exampleFor === current;

  // revise: rewrite the current example with the requested changes instead of starting over.
  // Write example / Rewrite: the email types out live (subject, then body). Stop aborts; nothing changes then.
  async function writeExample(revise = false) {
    if (!embedded && !revise && example.trim() && !window.confirm("Replace the example with a new one?")) return;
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
      const r = await fetch(`${basePath}/api/public/brief/${encodeURIComponent(token)}/example/stream`, {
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
          ...(revise ? { previous: embedded ? selectedDraft : example, changes: changes.trim() } : {}),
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
          if (embedded) {
            setVersionInfo((list) => [...list, { context: current, note: revise ? changes.trim() : "Original draft", sources: e.findings }]);
            if (!compare) setLeft(activeVersion);
            setActiveVersion(versions.length);
            setInspector("Versions");
          }
          setVersions((list) => [...list, draft]);
          // Follow revisions until someone edits the final text or explicitly chooses another version.
          setFinalEmail((text) => (!text || (embedded && versions.includes(text)) ? draft : text));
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
    if (checking || !email) return;
    if (mailboxes.length >= 20) return setMailboxError("You can add up to 20 addresses.");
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

  async function save(): Promise<string> {
    // If creation failed after saving, reuse the answer (and its attachments) on retry.
    if (submissionId) return submissionId;
    if (!options) throw new Error("Wait for the company lists and try again.");
    const from =
      sender === "instantly"
        ? mailboxes.map((m) => m.email)
        : gmail
          ? [gmail]
          : [];
    if (!from.length) throw new Error("Choose a sending account.");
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
          ...(embedded ? { recipient_keys: selected } : { lead_list: pick(options.lead_lists, leadList) }),
          prompt: prompt.trim(),
          example: finalEmail.trim(),
          versions,
          banner_position: bannerPosition,
          signature: signature.trim() || null,
          signature_file_id: logo?.id,
          file_ids: files.map((f) => f.id),
          model: model || options.default_model,
          revisions,
        }),
      });
      if (!r.ok) throw new Error(await problem(r));
      const { id } = (await r.json()) as { id: string };
      if (embedded) setSubmissionId(id);
      return id;
    } finally {
      setBusy(false);
    }
  }

  const bannerFiles = files.filter((f) => f.purpose === "banner");
  const steps = [
    { title: "Supplier", ready: Boolean(supplier) },
    { title: "Buyers", ready: buyers.length > 0 },
    {
      title: "Contact list",
      next: "Continue to instructions",
      ready: Boolean(campaign ? campaign.name.trim() && supplier && buyers.length && selected.length : leadList),
    },
    { title: "Instructions", next: "Continue to draft", ready: Boolean(prompt.trim()) },
    { title: "Example", next: "Review email", ready: exampleReady },
    { title: "Final email", next: "Choose sender", ready: Boolean(finalEmail.trim()) },
    { title: "Sender", ready: true },
  ];
  const last = steps.length - 1;
  const locked = busy || writing || uploading || checking;
  const canVisit = (to: number) =>
    !locked && !submissionId && to <= maxStep && steps.slice(first, to).every((s) => s.ready);
  const go = (to: number) => {
    setError(null);
    if (embedded && step === 4 && to > step && finalEmail !== selectedDraft) {
      const edited = finalEmail && !versions.includes(finalEmail);
      if (!edited || window.confirm("Replace your edited final email with this version? Cancel to keep your edits.")) {
        setFinalEmail(selectedDraft);
      } else {
        to = 5;
      }
    }
    setStep(to);
    setMaxStep((m) => Math.max(m, to));
    if (embedded) progress.current?.focus({ preventScroll: true });
    window.scrollTo({ top: 0 });
  };
  // Client links save on the sender step. In-app answers are saved when Create campaign is pressed.
  function onForm(event: FormEvent) {
    event.preventDefault();
    if (locked) return;
    if (step < last) {
      if (steps[step].ready) go(step + 1);
      return;
    }
    if (sender === "instantly" && (!mailboxes.length || (embedded && instantlyAccount.trim()))) {
      return setError("Add the sending address first. Press Enter or choose Add.");
    }
    if (sender === "personal" && !gmail) return setError("Choose a Gmail account.");
    if (cc.trim() && !EMAIL.test(cc.trim())) return setError("Enter a valid Cc address.");
    if (!steps.every((s) => s.ready)) return setError("Complete the earlier steps first.");
    if (campaign) return go(last + 1);
    setError(null);
    void save().then(() => setSaved(true)).catch((e) => setError(errorMessage(e)));
  }
  const supplierName = (id: string) => pick(options?.suppliers ?? [], id)?.name ?? "";

  if (!campaign && (loadError || !options)) {
    return (
      <main className="gz gz-center">
        <GaziLogo />
        {loadError ? (
          <p className="notice notice-error" role="alert">
            {loadError}
          </p>
        ) : (
          <p className="gz-muted">Loading…</p>
        )}
      </main>
    );
  }

  if (saved) {
    return (
      <main className="gz gz-center">
        <GaziLogo />
        <h1 className="gz-q">Your campaign setup is saved</h1>
        <p className="gz-lede">We&apos;ll write the emails from it and send them to you for approval first.</p>
        <button className="gz-btn" type="button" onClick={() => setSaved(false)}>
          Edit the setup
        </button>
      </main>
    );
  }

  const wide = step === 4 || step === 5;
  const ModelOptions = embedded ? "details" : "div";
  const Content = embedded ? "div" : "main";
  const delivery = step > last;
  const showPair = compare && versions.length > 1;
  function chooseVersion(index: number, other = false) {
    if (other) {
      if (index === activeVersion) setActiveVersion(left);
      setLeft(index);
    } else {
      if (index === left) setLeft(activeVersion);
      setActiveVersion(index);
    }
  }
  function draftCard(index: number, other = false) {
    const text = versions[index];
    return (
      <article className="paper draft-paper">
        <div className="paper-tools">
          <select aria-label={other ? "Comparison version" : "Working version"} disabled={writing}
            value={index} onChange={(e) => chooseVersion(Number(e.target.value), other)}>
            {versions.map((_, n) => <option value={n} key={n}>Version {n + 1}</option>)}
          </select>
          {index === versions.length - 1 && <span className="latest">Latest</span>}
          <VersionCopy whole text={text} label={`Copy version ${index + 1}`} />
        </div>
        <VersionText key={index} draft={text} version={index + 1} />
        {other && <button className="gz-btn gz-btn-small" type="button" disabled={locked}
          onClick={() => chooseVersion(index)}>Work on version {index + 1} →</button>}
      </article>
    );
  }
  return (
    <div className={embedded ? "gz gz-embedded" : "gz"}>
      {!embedded && options && <header className="gz-top">
        <GaziLogo />
        {SHOW_FIND_BUYERS && (
          <div className="gz-switch" role="tablist" aria-label="Client page">
            {(
              [
                ["setup", "Campaign setup"],
                ["buyers", "Find buyers"],
              ] as const
            ).map(([key, label]) => (
              <button key={key} type="button" role="tab" aria-selected={tab === key} onClick={() => setTab(key)}>
                {label}
              </button>
            ))}
          </div>
        )}
        <span className="gz-muted gz-ws">{options.workspace}</span>
      </header>}

      {tab === "buyers" && options && (
        <main className="gz-main gz-wide">
          <h1 className="gz-q">Find buyers</h1>
          <p className="gz-lede">
            Gazi reads the supplier&apos;s catalogues and searches the web for companies in a region that import or
            would buy these products. It takes 5 to 15 minutes.
          </p>
          {buyersNotice && (
            <p className={buyersNotice.tone === "error" ? "notice notice-error" : "notice notice-plain"} role="status">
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
        </main>
      )}

      {campaign && (
        <>
        <div className="campaign-intro">
          <div>
            <h1 className="title">New campaign</h1>
            <p>{supplier && buyer && options ? `Sales outreach from ${supplierName(supplier)} to ${pick(options.buyers, buyer)?.name ?? "selected buyers"}${buyers.length > 1 ? ` and ${buyers.length - 1} more` : ""}.` : "Choose your audience, write your email and plan delivery."}</p>
          </div>
          {step === 4 && <div className="view-switch" role="group" aria-label="Draft layout">
            <button type="button" aria-pressed={!showPair} onClick={() => setCompare(false)}>Single</button>
            <button type="button" aria-pressed={showPair} disabled={versions.length < 2 || writing}
              title={versions.length < 2 ? "Create a second draft to compare" : "Compare two versions"}
              onClick={() => { if (left === activeVersion) setLeft(activeVersion ? activeVersion - 1 : 1); setCompare(true); }}>Compare</button>
          </div>}
        </div>
        <nav className="campaign-progress" aria-label="Campaign setup" ref={progress} tabIndex={-1}>
          {["Audience", "Instructions", "Draft", "Final email", "Sender", "Delivery"].map((label, i) => {
            const target = first + i;
            const done = target < step;
            return (
              <button
                key={label}
                data-done={done}
                type="button"
                aria-label={label}
                aria-current={step === target ? "step" : undefined}
                disabled={!canVisit(target) || target > last}
                onClick={() => go(target)}
              >
                <span aria-hidden="true">{done ? "✓" : i + 1}</span>
                <span>{label}</span>
              </button>
            );
          })}
        </nav>
        </>
      )}
      <form hidden={delivery} onSubmit={onForm} noValidate style={tab === "setup" ? undefined : { display: "none" }}>
        {!embedded && <nav className="gz-route" aria-label="Setup steps">
          <ol>
            {steps.map((s, i) => (
              <li key={s.title} data-state={i === step ? "now" : i <= maxStep ? "done" : "later"}>
                <button
                  type="button"
                  disabled={i > maxStep}
                  aria-current={i === step ? "step" : undefined}
                  onClick={() => go(i)}
                >
                  <span className="gz-port" aria-hidden="true" />
                  <span className="gz-port-name">{s.title}</span>
                </button>
              </li>
            ))}
          </ol>
          <p className="gz-muted gz-count">
            Step {step + 1} of {steps.length}
          </p>
        </nav>}

        <Content key={step} className={wide ? "gz-main gz-wide" : "gz-main"}>
          {!embedded && options && !options.hubspot_connected && (
            <p className="notice notice-plain">
              Suppliers, buyers and contact lists come from HubSpot, which isn&apos;t connected yet. Ask the person who
              sent you this link to connect it, then reload.
            </p>
          )}

          {options && step === 0 && (
            <Question title="Which supplier is this campaign for?" hint="The company whose products the emails offer.">
              <label htmlFor="b-supplier" className="sr-only">
                Supplier
              </label>
              <select id="b-supplier" className="gz-input" value={supplier} onChange={(e) => setSupplier(e.target.value)}>
                <option value="">Choose a supplier</option>
                {options.suppliers.map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.name}
                  </option>
                ))}
              </select>
            </Question>
          )}

          {options && step === 1 && (
            <Question
              title="Which buyers should hear from you?"
              hint="Every buyer you pick gets the same campaign. Labels show the supplier each buyer is linked to in HubSpot."
            >
              <BuyerSelect
                options={options.buyers}
                selected={buyers}
                onChange={setBuyers}
                supplier={supplier}
                supplierName={supplierName}
              />
            </Question>
          )}

          {campaign && step === first && (
            <Audience
              campaign={campaign}
              options={options}
              error={loadError}
              retry={retry}
              supplier={supplier}
              setSupplier={setSupplier}
              buyers={buyers}
              setBuyers={changeBuyers}
              supplierName={supplierName}
              contacts={contacts}
              selected={selected}
              setSelected={setSelected}
              contactError={contactError}
              refresh={() => { changeBuyers(buyers); setRefresh((n) => n + 1); }}
            />
          )}

          {!embedded && options && step === 2 && (
            <Question title="Which contact list holds the people to email?" hint="A contact list from HubSpot.">
              <label htmlFor="b-leads" className="sr-only">
                Contact list
              </label>
              <select id="b-leads" className="gz-input" value={leadList} onChange={(e) => setLeadList(e.target.value)}>
                <option value="">Choose a list</option>
                {options.lead_lists.map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.name}
                  </option>
                ))}
              </select>
            </Question>
          )}

          {options && step === 3 && (
            <Question
              title={embedded ? "Writing instructions" : "How should the email read?"}
              hint="Describe the offer, the tone and what you want the buyer to do next."
            >
              <label htmlFor="b-prompt" className="sr-only">
                Instructions
              </label>
              <textarea
                id="b-prompt"
                maxLength={embedded ? 4000 : 5000}
                className="gz-input gz-area"
                rows={embedded ? 6 : 8}
                placeholder="e.g. Offer our certified organic turmeric and chilli. Friendly, under 100 words, end with a question about a sample."
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
              />
              <div className="gz-row">
                <ModelOptions className="gz-field">
                  {embedded && <summary>Writing model</summary>}
                  <label className={embedded ? "sr-only" : undefined} htmlFor="b-model">AI model</label>
                  <ModelSelect options={options} value={model || options.default_model} onChange={setModel} />
                </ModelOptions>
                <label className="gz-check">
                  <input type="checkbox" checked={research} onChange={(e) => setResearch(e.target.checked)} />
                  <span>
                    Research online
                    <small>Search the web for facts about both companies first.</small>
                  </span>
                </label>
              </div>
              <label className="gz-check">
                <input
                  type="checkbox"
                  checked={attachOn || files.length > 0}
                  disabled={files.length > 0}
                  onChange={(e) => setAttachOn(e.target.checked)}
                />
                <span>
                  {embedded ? "Reference files and banner" : "Add attachments"}
                  <small>Use a catalogue or price list for context, or add a banner to the first email.</small>
                </span>
              </label>
              {(attachOn || files.length > 0) && (
                <div className="gz-attach">
                  {files.length > 0 && (
                    <ul className="chips" aria-label="Attached files">
                      {files.map((f) => (
                        <li key={f.id} className="chip">
                          {f.purpose === "banner" && <strong>Banner: </strong>}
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
                  <div className="gz-row">
                    <div className="gz-field">
                      <label htmlFor="b-files">Reference files</label>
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
                    <div className="gz-field">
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
                  </div>
                  {fileError ? (
                    <p id="b-files-hint" className="gz-hint gz-error" role="alert">
                      {fileError}
                    </p>
                  ) : (
                    <p id="b-files-hint" className="gz-hint">
                      {uploading
                        ? "Uploading…"
                        : `PDF, PNG or JPEG. Up to ${MAX_FILES} files, ${MAX_FILE_MB} MB each, ${MAX_AI_MB} MB in all. Name a file in your instructions to say what it's for.`}
                    </p>
                  )}
                </div>
              )}
            </Question>
          )}

          {options && embedded && step === 4 && (
            <section className="draft-space" aria-label="Email draft">
              <div className="draft-actions">
                {buyers.length > 1 && <label>Sample buyer <select className="gz-input" value={buyer} disabled={writing}
                  onChange={(e) => setPreviewBuyer(e.target.value)}>
                  {buyers.map((id) => <option key={id} value={id}>{pick(options.buyers,id)?.name}</option>)}
                </select></label>}
                {exampleStream ? <button type="button" className="gz-btn" onClick={() => exampleStream.abort()}>
                  {searching ? "Searching…" : "Writing…"} Stop</button> :
                  <button type="button" className={versions.length ? "gz-btn" : "gz-btn gz-btn-primary"}
                    disabled={locked || versions.length >= 30} onClick={() => void writeExample()}>
                    {versions.length ? "+ New draft" : "Create draft"}
                  </button>}
                {versions.length === 1 && <small>Create another version to compare drafts.</small>}
                {versions.length >= 30 && <small>Version limit reached. Choose a draft to review.</small>}
              </div>
              <div className={showPair ? "draft-grid paired" : "draft-grid"} key={String(showPair)}>
                {showPair && draftCard(left,true)}
                {writing || !versions.length ? <article className="paper compose-placeholder">
                  <h2>{writing ? "Writing draft…" : "Email draft"}</h2>
                  <p>{writing ? example : "Create a draft from your instructions. Review it here before choosing a sender."}</p>
                </article> : draftCard(activeVersion)}
                {!showPair && <aside className="paper draft-inspector">
                  <div className="inspection-tabs">
                    {["Versions","Sources","Instructions"].map((tab) => <button type="button" key={tab} aria-pressed={tab === inspector}
                      onClick={() => setInspector(tab)}>{tab}</button>)}
                  </div>
                  {inspector === "Versions" && !versions.length && <p>Draft history will appear here.</p>}
                  {inspector === "Versions" && versions.map((_, i) => (
                    <button key={i} type="button" className="history-entry" disabled={writing} aria-pressed={activeVersion === i}
                      onClick={() => chooseVersion(i)}>
                      <strong>Version {i + 1}</strong> {i === versions.length - 1 && <span className="latest">Latest</span>}
                      <small>{versionInfo[i]?.note}</small>
                    </button>
                  )).reverse()}
                  {inspector === "Instructions" && <p>{prompt}</p>}
                  {inspector === "Sources" && (!versionInfo[activeVersion]?.sources.length ? <p>No sources for this version.</p> :
                    <ul className="findings">{versionInfo[activeVersion].sources.map((f,i) =>
                      <li key={i}>{f.fact}<Source value={f.source} /></li>)}</ul>)}
                </aside>}
              </div>
              {exampleError && <p className="gz-error" role="alert">{exampleError}</p>}
              {!!versions.length && !selectedValid && !writing && <p className="gz-error">This version uses earlier answers. Select a matching version or create a new draft.</p>}
              {!!versions.length && <div className="rewrite-row">
                <span aria-hidden="true">✧</span>
                <input aria-label="Rewrite instructions" id="b-changes" value={changes} disabled={writing || !selectedValid} maxLength={2000}
                  placeholder={`Describe a change to Version ${activeVersion + 1}…`} onChange={(e) => setChanges(e.target.value)}
                  onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); if (changes.trim() && !writing && versions.length < 30) void writeExample(true); } }} />
                <button type="button" className="gz-btn" disabled={locked || !selectedValid || !changes.trim() || versions.length >= 30}
                  onClick={() => void writeExample(true)}>Rewrite</button>
              </div>}
              {showPair && <div className="pair-notes">
                <details><summary>Instructions</summary><p>{prompt}</p></details>
                <details><summary>Sources · Version {activeVersion + 1}</summary>
                  {versionInfo[activeVersion]?.sources.length ? <ul className="findings">{versionInfo[activeVersion].sources.map((f,i) =>
                    <li key={i}>{f.fact}<Source value={f.source} /></li>)}</ul> : <p>No sources for this version.</p>}
                </details>
              </div>}
            </section>
          )}
          {options && !embedded && step === 4 && (
            <Question
              title={embedded ? "Sample email" : "Write an example"}
              hint={embedded
                ? `From ${supplierName(supplier)} to ${pick(options.buyers, buyer)?.name}.`
                : "Check the wording and ask for changes. Every draft is kept."}
            >
              <div className="gz-split">
                <div className="gz-stack">
                  {buyers.length > 1 && (
                    <div className="gz-field">
                      <label htmlFor="b-example-for">Example for</label>
                      <select
                        id="b-example-for"
                        className="gz-input"
                        value={buyer}
                        onChange={(e) => setPreviewBuyer(e.target.value)}
                      >
                        {buyers.map((id) => (
                          <option key={id} value={id}>
                            {pick(options.buyers, id)?.name ?? id}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}
                  <div className={embedded ? "draft-toolbar" : "gz-stack"}>
                    {embedded && <h3 className="gz-label">Latest draft</h3>}
                  {exampleStream ? (
                    <button className="gz-btn" type="button" onClick={() => exampleStream.abort()}>
                      {searching ? "Searching the web… Stop" : "Writing… Stop"}
                    </button>
                  ) : (
                    <button
                      className={example ? "gz-btn" : "gz-btn gz-btn-primary"}
                      type="button"
                      disabled={writing || !supplier || !buyer || !prompt.trim()}
                      onClick={() => void writeExample()}
                    >
                      {embedded ? (example ? "New draft" : "Create draft") : (example ? "Write a new one" : "Write the example")}
                    </button>
                  )}
                  </div>
                  <label htmlFor="b-example" className="sr-only">
                    Latest draft
                  </label>
                  <textarea
                    id="b-example"
                    className="gz-input gz-area gz-draft"
                    rows={embedded ? 9 : 14}
                    value={example}
                    readOnly
                    placeholder={embedded ? "Your draft will appear here." : "The draft appears here as Gazi writes it."}
                  />
                  {exampleError && (
                    <p className="gz-hint gz-error" role="alert">
                      {exampleError}
                    </p>
                  )}
                  {example.trim() && (
                    <div className="gz-field">
                      <label htmlFor="b-changes">Change something</label>
                      <div className="gz-inline">
                        <input
                          id="b-changes"
                          className="gz-input"
                          placeholder="Mention the organic certificate"
                          value={changes}
                          maxLength={2000}
                          onChange={(e) => setChanges(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" && changes.trim() && !writing) {
                              e.preventDefault(); // Enter rewrites instead of moving on
                              void writeExample(true);
                            }
                          }}
                        />
                        <button
                          className="gz-btn"
                          type="button"
                          disabled={writing || !changes.trim() || !supplier || !buyer || !prompt.trim()}
                          onClick={() => void writeExample(true)}
                        >
                          {writing ? "Rewriting…" : "Rewrite"}
                        </button>
                      </div>
                    </div>
                  )}
                  {revisions.length > 0 && (
                    <div className="gz-field">
                      <span className="gz-label">Changes so far</span>
                      <ol className="gz-changes">
                        {revisions.map((r, i) => (
                          <li key={i}>{r}</li>
                        ))}
                      </ol>
                    </div>
                  )}
                </div>
                <div className="gz-stack">
                  {embedded && (
                    <div className="draft-notes">
                      <h3 className="gz-label">Instructions</h3>
                      <p>{prompt}</p>
                    </div>
                  )}
                  <span className="gz-label">Versions</span>
                  {versions.length === 0 ? (
                    <p className="gz-muted">Each draft is saved here for comparison.</p>
                  ) : (
                    <ol className="gz-versions">
                      {versions.map((v, i) => (
                        <li key={i}>
                          <VersionCopy whole text={v} label={`Copy version ${i + 1}`} />
                          <details open={!embedded && i === versions.length - 1}>
                            <summary>
                              Version {i + 1}
                              <span>{embedded ? (i === versions.length - 1 ? "Latest" : "View") : i === 0 ? "First draft" : `After change ${i}`}</span>
                            </summary>
                            <VersionText draft={v} version={i + 1} />
                            <div className="gz-inline">
                              <button
                                className="gz-btn gz-btn-small"
                                type="button"
                                disabled={locked || !exampleReady}
                                onClick={() => {
                                  setFinalEmail(v);
                                  go(5);
                                }}
                              >
                                Use as final email
                              </button>
                            </div>
                          </details>
                        </li>
                      ))}
                    </ol>
                  )}
                  {findings.length > 0 && (
                    <div className="gz-field">
                      <span className="gz-label">What Gazi used</span>
                      <ul className="findings">
                        {findings.map((f, i) => (
                          <li key={i}>
                            <span>{f.fact}</span>
                            <Source value={f.source} />
                          </li>
                        ))}
                      </ul>
                      <p className="gz-hint">Check these. Facts from the web can be out of date.</p>
                    </div>
                  )}
                </div>
              </div>
              {example.trim() && !exampleReady && !writing && (
                <p className="gz-hint gz-error">
                  You changed an earlier answer since this was written. Write a new one to continue.
                </p>
              )}
            </Question>
          )}

          {options && step === 5 && (
            <Question
              title={embedded ? "Review the email" : "Your final email"}
              hint={embedded ? "Edit the sample that will guide each personalized email." : "Start with the first draft, paste another version or edit it by hand."}
            >
              <div className="gz-split">
                <div className="gz-stack">
                  <label htmlFor="b-final" className={embedded ? "gz-label final-label" : "sr-only"}>
                    Final email
                    {embedded && <span className="latest">{finalEmail === selectedDraft ? `Version ${activeVersion + 1}` : "Edited"}</span>}
                  </label>
                  <textarea
                    id="b-final"
                    maxLength={10000}
                    className="gz-input gz-area"
                    rows={embedded ? 9 : 14}
                    value={finalEmail}
                    onChange={(e) => setFinalEmail(e.target.value)}
                  />
                  <div className="gz-field">
                    <label htmlFor="b-signature">Signature</label>
                    <textarea
                      id="b-signature"
                      className="gz-input gz-area"
                      rows={embedded ? 3 : 4}
                      maxLength={2000}
                      placeholder={"Your name\nCompany\nPhone"}
                      value={signature}
                      onChange={(e) => setSignature(e.target.value)}
                    />
                    <p className="gz-hint">Added under every email.</p>
                  </div>
                  <div className="gz-field">
                    <label htmlFor="signature-image">Signature image (optional)</label>
                    <div className="signature-image-controls">
                      {logo && <>
                        {/* eslint-disable-next-line @next/next/no-img-element -- local upload preview */}
                        <img src={logo.url} alt="Selected signature" />
                        <span>{logo.name}</span>
                      </>}
                      <input id="signature-image" className="sr-only" type="file" accept="image/png,image/jpeg"
                        disabled={locked} onChange={(e) => {
                          const file = e.target.files?.[0];
                          e.target.value = "";
                          if (file) void addLogo(file);
                        }} />
                      <label className="gz-btn gz-btn-small" htmlFor="signature-image">
                        {uploading ? "Uploading…" : logo ? "Replace image" : "Upload image"}
                      </label>
                      {logo && <button className="gz-btn gz-btn-small gz-btn-quiet" type="button" disabled={locked}
                        onClick={() => { setLogo(null); setLogoError(""); }}>Remove</button>}
                    </div>
                    {logoError && <p className="gz-error" role="alert">{logoError}</p>}
                    <p className="gz-hint">PNG or JPEG up to 1 MB. Appears below your signature in this campaign, including follow-ups and replies. Anyone with the image link can view it.</p>
                  </div>
                  {bannerFiles.length > 0 && (
                    <div className="gz-field">
                      <label htmlFor="b-banner-pos">Banner position</label>
                      <select
                        id="b-banner-pos"
                        className="gz-input"
                        value={bannerPosition}
                        onChange={(e) => setBannerPosition(e.target.value as typeof bannerPosition)}
                      >
                        <option value="middle">After the first paragraph (recommended)</option>
                        <option value="top">At the top</option>
                        <option value="bottom">Above the signature</option>
                      </select>
                      <p className="gz-hint">First email only. A banner at the very top makes a cold email look like an advert.</p>
                    </div>
                  )}
                </div>
                <div className="gz-stack">
                  <FinalVersions
                    versions={embedded ? versions : []}
                    active={activeVersion}
                    matches={(index) => versionInfo[index]?.context === current}
                    finalEmail={finalEmail}
                    apply={(index) => {
                      chooseVersion(index);
                      setFinalEmail(versions[index]);
                    }}
                  >
                  <EmailPreview
                    text={finalEmail}
                    banners={bannerFiles.filter((f) => f.url).map((f) => ({ src: f.url ?? "", alt: f.name }))}
                    position={bannerPosition}
                    signature={signature}
                    signatureImage={logo?.url}
                  />
                  </FinalVersions>
                </div>
              </div>
            </Question>
          )}

          {options && step === 6 && (
            <Question title={embedded ? "Sending accounts" : "Who sends it?"} hint="Replies go to the mailbox that sent the email.">
              {!embedded && <fieldset className="gz-cards">
                <legend className="sr-only">Email sender</legend>
                <label className="gz-card">
                  <input type="radio" name="sender" checked={sender === "instantly"} onChange={() => setSender("instantly")} />
                  <span>
                    <strong>Instantly</strong>
                    <small>A mailbox connected in Instantly</small>
                  </span>
                </label>
                <label className="gz-card">
                  <input type="radio" name="sender" checked={sender === "personal"} onChange={() => setSender("personal")} />
                  <span>
                    <strong>Personal</strong>
                    <small>One of your connected Gmail accounts</small>
                  </span>
                </label>
              </fieldset>}
              {sender === "instantly" ? (
                <div className="gz-field">
                  <label htmlFor="b-instantly">Instantly email accounts</label>
                  {mailboxes.length > 0 && (
                    <ul className="chips" aria-label="Added email accounts">
                      {mailboxes.map((m) => (
                        <li key={m.email} className="chip">
                          {m.email}
                          {!m.active && <span className="gz-muted"> (not active in Instantly)</span>}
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
                  <div className="gz-inline">
                    <input
                      id="b-instantly"
                      disabled={checking}
                      className="gz-input"
                      type="email"
                      list="b-instantly-list"
                      autoComplete="off"
                      placeholder="name@yourcompany.com"
                      value={instantlyAccount}
                      onChange={(e) => {
                        setError(null);
                        setInstantlyAccount(e.target.value);
                        setMailboxError(null);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault(); // Enter adds the address instead of saving
                          void addMailbox();
                        }
                      }}
                      aria-invalid={mailboxError ? true : undefined}
                      aria-describedby="b-instantly-hint"
                    />
                    <button
                      className="gz-btn"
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
                  <p id="b-instantly-hint" className={mailboxError ? "gz-hint gz-error" : "gz-hint"} role={mailboxError ? "alert" : undefined}>
                    {mailboxError ?? "Press Enter to verify and add each address. You can add up to 20."}
                  </p>
                </div>
              ) : (
                <div className="gz-field">
                  <label htmlFor="b-gmail">Gmail account</label>
                  <select id="b-gmail" className="gz-input" value={gmail} onChange={(e) => setGmail(e.target.value)}>
                    <option value="">
                      {options.gmail_accounts.length ? "Choose an account" : "No Gmail accounts connected yet"}
                    </option>
                    {options.gmail_accounts.map((a) => (
                      <option key={a}>{a}</option>
                    ))}
                  </select>
                </div>
              )}
              <div className="gz-field">
                <label htmlFor="b-cc">Cc (optional)</label>
                <input
                  id="b-cc"
                  className="gz-input"
                  type="email"
                  placeholder="sales@yourcompany.com"
                  value={cc}
                  onChange={(e) => setCc(e.target.value)}
                />
              </div>
              <dl className="gz-review">
                <dt>Supplier</dt>
                <dd>{supplierName(supplier)}</dd>
                <dt>Buyers</dt>
                <dd>{buyers.map((id) => pick(options.buyers, id)?.name).join(", ")}</dd>
                <dt>{embedded ? "Recipients" : "Contact list"}</dt>
                <dd>{embedded ? contacts?.filter((r) => selected.includes(r.key)).map((r) => r.email).join(", ") : pick(options.lead_lists, leadList)?.name}</dd>
                <dt>Final email</dt>
                <dd>{finalEmail.split("\n")[0].replace(/^subject:\s*/i, "")}</dd>
              </dl>
            </Question>
          )}

          {error && (
            <p className="notice notice-error" role="alert">
              {error}
            </p>
          )}
          <div className="gz-nav">
            {step > first ? (
              <button className="gz-btn gz-btn-quiet" type="button" disabled={locked} onClick={() => go(step - 1)}>
                Back
              </button>
            ) : (
              <span />
            )}
            {step < last ? (
              <button className="gz-btn gz-btn-primary" type="submit" disabled={locked || !steps[step]?.ready}>
                {embedded ? `${steps[step].next}  →` : "Continue"}
              </button>
            ) : (
              <button
                className="gz-btn gz-btn-primary"
                type="submit"
                disabled={locked || !exampleReady || !finalEmail.trim()}
              >
                {busy ? "Saving…" : embedded ? "Set delivery" : "Save campaign setup"}
              </button>
            )}
          </div>
        </Content>
      </form>
      {/* Keep delivery mounted so that going back to edit the email preserves the schedule. */}
      {campaign && maxStep > last && (
        <div hidden={!delivery}>
          {campaign.delivery(save, submissionId ? undefined : () => go(last))}
        </div>
      )}
    </div>
  );
}

// One survey screen: the question gets focus when it appears, so keyboard and screen-reader users land on it.
function Question(props: { title: string; hint: string; children: ReactNode }) {
  const ref = useRef<HTMLHeadingElement>(null);
  useEffect(() => ref.current?.focus(), []);
  return (
    <section className="gz-step">
      <h1 className="gz-q" ref={ref} tabIndex={-1}>
        {props.title}
      </h1>
      <p className="gz-lede">{props.hint}</p>
      {props.children}
    </section>
  );
}

// Models grouped by provider. Only OpenAI runs today; the others are listed so it's clear they're on the way.
function ModelSelect(props: { options: Options; value: string; onChange: (v: string) => void }) {
  return (
    <select id="b-model" className="gz-input" value={props.value} onChange={(e) => props.onChange(e.target.value)}>
      <optgroup label="OpenAI">
        {props.options.models.map((m) => (
          <option key={m} value={m}>
            {m}
            {m === props.options.default_model ? " (default)" : ""}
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

// Buyers in a dropdown: search, tick several, each labelled with the supplier(s) it's linked to in HubSpot.
// Buyers linked to the chosen supplier come first.
function BuyerSelect(props: {
  options: BuyerOption[];
  selected: string[];
  onChange: (ids: string[]) => void;
  supplier: string;
  supplierName: (id: string) => string;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [open]);
  const q = query.trim().toLowerCase();
  const shown = props.options.filter((o) => o.name.toLowerCase().includes(q));
  const linked = shown.filter((o) => o.supplier_ids?.includes(props.supplier));
  const others = shown.filter((o) => !o.supplier_ids?.includes(props.supplier));
  const toggle = (id: string) =>
    props.onChange(props.selected.includes(id) ? props.selected.filter((x) => x !== id) : [...props.selected, id]);
  const row = (o: BuyerOption) => (
    <label key={o.id} className="gz-option">
      <input type="checkbox" checked={props.selected.includes(o.id)} onChange={() => toggle(o.id)} />
      <span className="gz-option-name">{o.name}</span>
      <span className="gz-tags">
        {(o.supplier_ids ?? []).length === 0 ? (
          <span className="gz-tag gz-tag-none">No supplier linked</span>
        ) : (
          (o.supplier_ids ?? []).map((sid) => (
            <span key={sid} className="gz-tag">
              {props.supplierName(sid) || "Supplier"}
            </span>
          ))
        )}
      </span>
    </label>
  );
  return (
    <div
      className="gz-combo"
      ref={box}
      onKeyDown={(e) => {
        if (e.key === "Escape" && open) {
          setOpen(false);
          box.current?.querySelector("button")?.focus();
        }
      }}
      onBlur={(e) => {
        if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget)) setOpen(false);
      }}
    >
      <button
        type="button"
        className="gz-input gz-combo-button"
        id="b-buyers"
        disabled={!props.options.length}
        aria-expanded={open}
        aria-controls={open ? "b-buyer-list" : undefined}
        onClick={() => setOpen((v) => !v)}
      >
        {props.selected.length === 0
          ? "Choose buyers"
          : `${props.selected.length} buyer${props.selected.length === 1 ? "" : "s"} selected`}
      </button>
      {open && (
        <div className="gz-combo-panel" id="b-buyer-list" role="group" aria-label="Buyers">
          <input
            className="gz-input"
            type="search"
            placeholder="Search buyers"
            aria-label="Search buyers"
            value={query}
            autoFocus
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && e.preventDefault()}
          />
          <div className="gz-combo-list">
            {linked.length > 0 && <p className="gz-group">Linked to {props.supplierName(props.supplier)}</p>}
            {linked.map(row)}
            {others.length > 0 && linked.length > 0 && <p className="gz-group">Other buyers</p>}
            {others.map(row)}
            {shown.length === 0 && <p className="gz-muted">No buyers match.</p>}
          </div>
          <button type="button" className="gz-btn gz-btn-small" onClick={() => {
            setOpen(false);
            box.current?.querySelector("button")?.focus();
          }}>
            Done
          </button>
        </div>
      )}
      {props.selected.length > 0 && (
        <ul className="chips" aria-label="Selected buyers">
          {props.selected.map((id) => (
            <li key={id} className="chip">
              {props.options.find((o) => o.id === id)?.name ?? id}
              <button type="button" className="link-button" aria-label="Remove" onClick={() => toggle(id)}>
                ×
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}


// Keep the name editable while the workspace's HubSpot and Instantly data arrives.
function Audience(props: {
  campaign: CampaignSetup;
  options: Options | null;
  error: string | null;
  retry: () => void;
  supplier: string;
  setSupplier: (id: string) => void;
  buyers: string[];
  setBuyers: (ids: string[]) => void;
  supplierName: (id: string) => string;
  contacts: Recipient[] | null;
  selected: string[];
  setSelected: (keys: string[]) => void;
  contactError: string;
  refresh: () => void;
}) {
  const { campaign, options, error, retry } = props;
  const [query, setQuery] = useState("");
  const company = (r: Recipient) => r.company_ids.split(",").map((id) => options?.buyers.find((b) => b.id === id)?.name).join(", ");
  const visible = (props.contacts ?? []).filter((r) =>
    [r.firstname,r.lastname,r.email,company(r)].join(" ").toLowerCase().includes(query.trim().toLowerCase()));
  const marked = new Set(props.selected);
  const waiting = !options && !error;
  const empty = options?.hubspot_connected && (!options.suppliers.length || !options.buyers.length);
  const missing = options && !options.hubspot_connected;
  const placeholder = (
    <div className="gz-input audience-placeholder" aria-hidden="true">
      {waiting ? <span className="sk"><span className="sk-bar" /></span> : "Unavailable"}
    </div>
  );

  return (
    <section className="audience" aria-label="Campaign audience">
      <div className="paper setup-paper">
        <h2>Campaign details</h2>
        <p>Set up the campaign and select buyer companies.</p>
      <div className="audience-row">
        <div>
          <label htmlFor="campaign-name">Campaign name</label>
          <p>Only your team sees this.</p>
        </div>
        <input
          id="campaign-name"
          className="gz-input"
          placeholder="US spice importers, spring"
          maxLength={200}
          value={campaign.name}
          onChange={(e) => campaign.setName(e.target.value)}
        />
      </div>
      {waiting && <span role="status" className="sr-only">Getting your HubSpot lists</span>}
      {(error || missing || empty) && (
        <div className="notice notice-plain audience-notice" role="alert">
          <span>
            {error || (missing
              ? <>Connect HubSpot in <a href={`${basePath}/settings`} target="_blank" rel="noopener noreferrer">Settings</a> to select your audience.</>
              : "Check that HubSpot has suppliers and buyers. Then refresh the lists.")}
          </span>
          <button type="button" className="btn" onClick={retry}>Retry</button>
        </div>
      )}
      <div className="audience-row">
        <div>
          <label htmlFor="b-supplier">Supplier</label>
          <p>The company behind the offer.</p>
        </div>
        {options ? (
          <select id="b-supplier" className="gz-input" value={props.supplier} disabled={!options.suppliers.length}
            onChange={(e) => props.setSupplier(e.target.value)}>
            <option value="">Choose a supplier</option>
            {options.suppliers.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
          </select>
        ) : placeholder}
      </div>
      <div className="audience-row">
        <div>
          <label htmlFor="b-buyers">Buyer companies</label>
          <p>Choose companies to see their HubSpot contacts.</p>
        </div>
        {options ? (
          <BuyerSelect options={options.buyers} selected={props.buyers} onChange={props.setBuyers}
            supplier={props.supplier} supplierName={props.supplierName} />
        ) : placeholder}
      </div>
      </div>
      <div className="paper contacts-paper">
        <div className="paper-tools">
          <h2 id="recipient-label">Recipients</h2><span className="hub-label">HubSpot</span>
          <button type="button" className="btn" disabled={!props.buyers.length || (!props.contacts && !props.contactError)}
            onClick={() => { if (!props.selected.length || window.confirm("Refresh contacts and clear your selection?")) props.refresh(); }}>↻ Refresh</button>
        </div>
        <p>Choose contacts to email. Changing buyers clears your selection.</p>
        <input type="search" className="gz-input" aria-label="Search contacts" placeholder="Search by name, email or company"
          value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") e.preventDefault(); }} />
        <div role="group" aria-labelledby="recipient-label" className="buyer-contacts">
          {!props.buyers.length ? <p>Select a buyer company first.</p>
            : props.contactError ? <p role="alert">{props.contactError}</p>
            : !props.contacts ? <p role="status">Loading HubSpot contacts…</p>
            : !props.contacts.length ? <p>No eligible email addresses found. Associate a contact in HubSpot, then refresh.</p>
            : <>
              <div className="contact-summary">
                <strong aria-live="polite">{props.selected.length} of {props.contacts.length} selected</strong>
                {!!props.selected.length && <button type="button" className="btn btn-quiet" onClick={() => props.setSelected([])}>Clear</button>}
              </div>
              {!visible.length ? <p>No matching contacts.</p> : <div className="contact-list">
                <div className="contact-line contact-cols">
                  <input type="checkbox" aria-label="Select all visible contacts"
                    checked={visible.every((r) => marked.has(r.key))}
                    ref={(el) => { if (el) el.indeterminate = visible.some((r) => marked.has(r.key)) && !visible.every((r) => marked.has(r.key)); }}
                    onChange={(e) => { const next = new Set(marked); for (const r of visible) { if (e.target.checked) next.add(r.key); else next.delete(r.key); } props.setSelected([...next]); }} />
                  <span>Name</span><span>Email</span><span>Company</span>
                </div>
                {visible.map((r) => <label key={r.key} className="contact-line">
                  <input type="checkbox" checked={marked.has(r.key)}
                    onChange={(e) => props.setSelected(e.target.checked ? [...props.selected,r.key] : props.selected.filter((k) => k !== r.key))} />
                  <strong><i aria-hidden="true">{((r.firstname[0] ?? "") + (r.lastname[0] ?? "") || r.email[0]).toUpperCase()}</i>
                    {[r.firstname,r.lastname].filter(Boolean).join(" ") || "No name"}</strong>
                  <span>{r.email}</span><span>{company(r)}</span>
                </label>)}
              </div>}
            </>}
        </div>
      </div>
    </section>
  );
}

// Browsing history never changes the working email. Only an explicit choice replaces it.
function FinalVersions({ versions, active, matches, finalEmail, apply, children }: {
  versions: string[];
  active: number;
  matches: (index: number) => boolean;
  finalEmail: string;
  apply: (index: number) => void;
  children: ReactNode;
}) {
  const [browse, setBrowse] = useState(false);
  const [index, setIndex] = useState(active);
  if (!versions.length) return <><span className="gz-label">Email preview</span>{children}</>;
  const draft = versions[index];
  const same = draft === finalEmail;
  function useVersion() {
    if (!same && finalEmail.trim() && !versions.includes(finalEmail) &&
        !window.confirm(`Replace your edits with Version ${index + 1}? Your signature and banner will stay the same.`)) return;
    apply(index);
    setBrowse(false);
  }
  return (
    <>
      <div className="view-switch final-switch" role="group" aria-label="Email review">
        <button type="button" aria-pressed={!browse} onClick={() => setBrowse(false)}>Email preview</button>
        <button type="button" aria-pressed={browse} onClick={() => setBrowse(true)}>Versions ({versions.length})</button>
      </div>
      {!browse ? children : (
        <section className="draft-paper final-versions" aria-label="Saved drafts">
          <div className="paper-tools">
            <select aria-label="Preview saved version" value={index} onChange={(e) => setIndex(Number(e.target.value))}>
              {versions.map((_, i) => <option key={i} value={i}>Version {i + 1}{i === versions.length - 1 ? " · Latest" : ""}</option>).reverse()}
            </select>
            <VersionCopy whole text={draft} label={`Copy version ${index + 1}`} />
          </div>
          <div className="final-apply">
            <button className="gz-btn gz-btn-primary" type="button" disabled={!matches(index) || same} onClick={useVersion}>
              {same ? "Already in editor" : `Use version ${index + 1}`}
            </button>
            <span className="gz-hint">{matches(index) ? "Copy individual paragraphs or use the whole draft." : "Earlier campaign details. Available for reference only."}</span>
          </div>
          <VersionText key={index} draft={draft} version={index + 1} />
        </section>
      )}
    </>
  );
}
