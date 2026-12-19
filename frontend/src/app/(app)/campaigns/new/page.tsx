"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";

import { BriefSurvey } from "@/components/brief/BriefSurvey";
import { CampaignForm, type CampaignValues, type NewCampaignExtras } from "@/components/campaigns/CampaignForm";
import { api, errorMessage, uploadFile, type Campaign, type Step } from "@/lib/api";
import { useWorkspace } from "@/lib/workspace";

/** New campaign: admins first fill the client page's survey (supplier, buyers, contact list, instructions, example,
 * final email, sender), then set the schedule and sequence. Members, or anyone who skips the survey, use the
 * builder on its own. `?answers=<id>` starts from answers a client already saved. */
export default function NewCampaignPage() {
  const router = useRouter();
  const { can, toast } = useWorkspace();
  const [answers, setAnswers] = useState<string | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [plain, setPlain] = useState(!can("admin"));

  useEffect(() => {
    const given = new URLSearchParams(window.location.search).get("answers");
    if (given) return setAnswers(given);
    if (!can("admin")) return;
    api<{ url_path: string }>("/v1/brief-links/in-app", { method: "POST" })
      .then((link) => setToken(link.url_path.replace("/brief/", "")))
      .catch((e) => {
        toast(errorMessage(e), "error");
        setPlain(true);
      });
  }, [can, toast]);

  // The campaign exists once this runs; anything below that fails is reported and can be redone on its page.
  async function finish(created: Campaign, extras: NewCampaignExtras) {
    try {
      const steps = await api<Step[]>(`/v1/campaigns/${created.id}/steps`);
      const timed = steps
        .slice(0, extras.delays.length)
        .map((s, i) => ({ ...s, delay_days: extras.delays[i] ?? s.delay_days }));
      await api(`/v1/campaigns/${created.id}/steps`, { method: "PUT", body: JSON.stringify({ steps: timed }) });
      if (extras.leads?.kind === "csv") {
        const params = new URLSearchParams({ campaign_id: created.id, filename: extras.leads.file.name });
        await uploadFile(`/v1/lead-imports?${params}`, extras.leads.file);
        toast(`Campaign created. Importing ${extras.leads.file.name}`);
      } else if (extras.leads?.kind === "apollo") {
        await api(`/v1/campaigns/${created.id}/apollo-search`, { method: "POST", body: JSON.stringify(extras.leads.body) });
        toast("Campaign created. Searching Apollo");
      } else toast("Campaign created");
    } catch (e) {
      toast(`Campaign created, but: ${errorMessage(e)} Finish it on the campaign page.`, "error");
    }
    router.push(`/campaigns/${created.id}`);
  }

  if (answers) {
    return (
      <div className="page" style={{ maxWidth: 920 }}>
        <header className="page-head" style={{ marginBottom: 8 }}>
          <div>
            <h1 className="title">Schedule and sequence</h1>
            <p className="lede">
              The setup is saved. Name the campaign and set when it sends. Gazi then creates it with the chosen sender,
              example email and banner, and imports the people in the HubSpot contact list as its buyers.
            </p>
          </div>
        </header>
        <CampaignForm
          fromAnswers
          submitLabel="Create campaign"
          onSubmit={async (values: CampaignValues, extras) => {
            const created = await api<Campaign>(`/v1/brief-submissions/${answers}/campaign`, {
              method: "POST",
              body: JSON.stringify({ ...values, channel: "email" }),
            });
            await finish(created, { ...extras, leads: null });
          }}
        />
      </div>
    );
  }

  if (!plain) {
    return (
      <div className="page" style={{ maxWidth: 1180 }}>
        <header className="page-head" style={{ marginBottom: 0 }}>
          <div>
            <h1 className="title">New campaign</h1>
            <p className="lede">
              First the client setup: supplier, buyers, contact list, how the email reads, the example and final email,
              and who sends it. Then the schedule.
            </p>
          </div>
          <button type="button" className="btn btn-quiet" onClick={() => setPlain(true)}>
            Skip the setup
          </button>
        </header>
        {token ? <BriefSurvey token={token} embedded onSaved={setAnswers} /> : <p className="muted">Loading…</p>}
      </div>
    );
  }

  return (
    <div className="page" style={{ maxWidth: 920 }}>
      <header className="page-head" style={{ marginBottom: 8 }}>
        <div>
          <h1 className="title">New campaign</h1>
          <p className="lede">Fill in each tab, then create the campaign. What you tell Gazi here is what it writes from.</p>
        </div>
      </header>
      <CampaignForm
        submitLabel="Create campaign"
        onSubmit={async (values, extras) => {
          const created = await api<Campaign>("/v1/campaigns", { method: "POST", body: JSON.stringify(values) });
          await finish(created, extras);
        }}
      />
    </div>
  );
}
