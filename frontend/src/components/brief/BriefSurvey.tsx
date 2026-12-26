"use client";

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
          // Follow revisions until someone edits the final text or explicitly chooses another version.
          setFinalEmail((text) => (!text || (embedded && text === before) ? draft : text));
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
        <nav className="campaign-progress" aria-label="Campaign setup" ref={progress} tabIndex={-1}>
          {["Audience", "Instructions", "Draft", "Final email", "Sender", "Delivery"].map((label, i) => {
            const target = first + i;
            const done = target < step;
            return (
              <button
                key={label}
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

        <Content className={wide ? "gz-main gz-wide" : "gz-main"}>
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

          {options && step === 4 && (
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
                          <details open={!embedded && i === versions.length - 1}>
                            <summary>
                              Version {i + 1}
                              <span>{embedded ? (i === versions.length - 1 ? "Latest" : "View") : i === 0 ? "First draft" : `After change ${i}`}</span>
                            </summary>
                            <div className="gz-version-text">{v}</div>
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
                              <button
                                className="gz-btn gz-btn-small gz-btn-quiet"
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
                  <label htmlFor="b-final" className="sr-only">
                    Final email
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
                  <span className="gz-label">Email preview</span>
                  <EmailPreview
                    text={finalEmail}
                    banners={bannerFiles.filter((f) => f.url).map((f) => ({ src: f.url ?? "", alt: f.name }))}
                    position={bannerPosition}
                    signature={signature}
                  />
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
                {embedded ? steps[step].next : "Continue"}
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
      <div className="audience-row">
        <div>
          <strong id="recipient-label">Recipients</strong>
          <p>Only checked contacts will be added. Changing buyers clears your selection.</p>
        </div>
        <div role="group" aria-labelledby="recipient-label" className="buyer-contacts">
          {!props.buyers.length ? <p>Select a buyer company first.</p>
            : props.contactError ? <p role="alert">{props.contactError}</p>
            : !props.contacts ? <p role="status">Loading HubSpot contacts…</p>
            : !props.contacts.length ? <p>No eligible email addresses found. Associate a contact with the buyer in HubSpot, then refresh.</p>
            : <>
              <div className="contact-summary">
                <strong aria-live="polite">{props.selected.length} of {props.contacts.length} selected</strong>
                <button type="button" className="btn btn-quiet" disabled={!props.selected.length} onClick={() => props.setSelected([])}>Clear</button>
              </div>
              <div className="contact-choices">
                {props.contacts.map((r) => (
                  <label key={r.key}>
                    <input type="checkbox" checked={props.selected.includes(r.key)}
                      onChange={(e) => props.setSelected(e.target.checked ? [...props.selected, r.key] : props.selected.filter((k) => k !== r.key))} />
                    <span>
                      <strong>{[r.firstname, r.lastname].filter(Boolean).join(" ") || r.email}</strong>
                      {(r.firstname || r.lastname) && <span>{r.email}</span>}
                      <small>{r.company_ids.split(",").map((id) => options?.buyers.find((b) => b.id === id)?.name).join(", ")}</small>
                    </span>
                  </label>
                ))}
              </div>
            </>}
          {!!props.buyers.length && (props.contacts || props.contactError) &&
            <button className="btn btn-quiet" type="button" onClick={props.refresh}>Refresh contacts</button>}
        </div>
      </div>
    </section>
  );
}
