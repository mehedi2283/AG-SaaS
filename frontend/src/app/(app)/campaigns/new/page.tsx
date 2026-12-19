"use client";

import { useRouter } from "next/navigation";

import { CampaignForm } from "@/components/campaigns/CampaignForm";
import { api, errorMessage, uploadFile, type Campaign, type Step } from "@/lib/api";
import { useWorkspace } from "@/lib/workspace";

export default function NewCampaignPage() {
  const router = useRouter();
  const { toast } = useWorkspace();
  return (
    <div className="page" style={{ maxWidth: 920 }}>
      <header className="page-head" style={{ marginBottom: 8 }}>
        <div>
          <h1 className="title">New campaign</h1>
          <p className="lede">
            Fill in each tab, then create the campaign. What you tell Gazi here is what it writes from.
          </p>
        </div>
      </header>
      <CampaignForm
        submitLabel="Create campaign"
        onSubmit={async (values, extras) => {
          const created = await api<Campaign>("/v1/campaigns", { method: "POST", body: JSON.stringify(values) });
          // The campaign exists now; anything below that fails is reported, and can be redone on its page.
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
              await api(`/v1/campaigns/${created.id}/apollo-search`, {
                method: "POST",
                body: JSON.stringify(extras.leads.body),
              });
              toast("Campaign created. Searching Apollo");
            } else toast("Campaign created");
          } catch (e) {
            toast(`Campaign created, but: ${errorMessage(e)} Finish it on the campaign page.`, "error");
          }
          router.push(`/campaigns/${created.id}`);
        }}
      />
    </div>
  );
}
