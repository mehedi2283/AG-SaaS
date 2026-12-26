"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useState } from "react";

import { BriefSurvey } from "@/components/brief/BriefSurvey";
import { CampaignForm } from "@/components/campaigns/CampaignForm";
import { api, type Campaign } from "@/lib/api";
import { useWorkspace } from "@/lib/workspace";

export default function NewCampaignPage() {
  const { can } = useWorkspace();
  if (!can("admin")) {
    return <div className="page">Ask a workspace owner or admin to create a campaign.</div>;
  }

  return (
    <div className="page campaign-new">
      <header className="campaign-head">
        <Link href="/campaigns" className="btn btn-quiet">Cancel</Link>
      </header>
      <Suspense>
        <Setup />
      </Suspense>
    </div>
  );
}

function Setup() {
  const router = useRouter();
  const { toast } = useWorkspace();
  const answers = useSearchParams().get("answers");
  const [name, setName] = useState("");

  function delivery(save: () => Promise<string>, back?: () => void, gmail?: string) {
    return (
      <CampaignForm
        gmail={gmail}
        campaignName={name}
        onNameChange={setName}
        onBack={back}
        submitLabel="Create campaign"
        onSubmit={async (values) => {
          const id = await save();
          const created = await api<Campaign>(`/v1/brief-submissions/${encodeURIComponent(id)}/campaign`, {
            method: "POST",
            body: JSON.stringify(values),
          });
          toast("Campaign created");
          router.replace(`/campaigns/${created.id}`);
        }}
      />
    );
  }

  if (answers) {
    return (
      <>
        <h1 className="title">New campaign</h1>
        <p className="lede">Using saved client answers. Check the schedule and follow-ups before creating the campaign.</p>
        {delivery(async () => answers)}
      </>
    );
  }

  return <BriefSurvey campaign={{ name, setName, delivery }} />;
}
