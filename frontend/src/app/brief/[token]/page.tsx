"use client";

import { useParams } from "next/navigation";

import { BriefSurvey } from "@/components/brief/BriefSurvey";

export default function CampaignBriefPage() {
  const { token } = useParams<{ token: string }>();
  return <BriefSurvey token={token} />;
}
