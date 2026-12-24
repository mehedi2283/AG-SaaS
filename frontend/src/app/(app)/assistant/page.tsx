"use client";

import Link from "next/link";
import { useState } from "react";

import { Icon, type IconName } from "@/components/Icon";
import { SkeletonRows } from "@/components/Skeleton";
import type { Search, Summary } from "@/components/buyers/FindBuyers";
import type { Campaign } from "@/lib/api";
import { useWorkspace } from "@/lib/workspace";
import { useInbox, useWorkspaceData } from "@/lib/workspace-data";

const questions = [
  { id: "inbox", label: "Which replies need attention?", icon: "inbox" },
  { id: "research", label: "Which buyers are high priority?", icon: "target" },
  { id: "campaigns", label: "Which campaigns have the most replies?", icon: "campaign" },
  { id: "audience", label: "Who will receive my campaign?", icon: "buyers" },
  { id: "usage", label: "How much AI usage is left?", icon: "sparkles" },
] as const satisfies readonly { id: string; label: string; icon: IconName }[];

type Question = (typeof questions)[number];

export default function AssistantPage() {
  const [question, setQuestion] = useState<Question>(questions[0]);
  return (
    <div className="page page-wide">
      <header className="page-head">
        <div>
          <h1 className="title">Ask GaziAI</h1>
          <p className="lede">Choose a question for a quick answer from your workspace records.</p>
        </div>
      </header>
      <div className="assistant-layout">
        <section className="panel guided-answers">
          <div className="panel-heading">
            <div><h2>Workspace assistant</h2><p>Guided questions · Read-only</p></div>
            <span className="icon-tile"><Icon name="sparkles" /></span>
          </div>
          <p className="asked-question">{question.label}</p>
          <div className="guided-answer" aria-live="polite">
            <Answer key={question.id} topic={question.id} />
          </div>
        </section>
        <section className="panel question-list">
          <h2>Questions</h2>
          {questions.map((q) => (
            <button key={q.id} type="button" aria-pressed={q === question} onClick={() => setQuestion(q)}>
              <Icon name={q.icon} />{q.label}<Icon name="next" size={14} />
            </button>
          ))}
        </section>
      </div>
    </div>
  );
}

function Answer({ topic }: { topic: Question["id"] }) {
  const { billing } = useWorkspace();
  const inbox = useInbox();
  const campaigns = useWorkspaceData<Campaign[]>(topic === "campaigns" ? "/v1/campaigns" : null);
  const searches = useWorkspaceData<Summary[]>(topic === "research" ? "/v1/buyer-searches" : null);
  const latest = searches.data?.find((s) => s.status === "done");
  const research = useWorkspaceData<Search>(latest ? `/v1/buyer-searches/${latest.id}` : null);
  const sources = topic === "inbox" ? [inbox] : [campaigns, searches, research];
  const failed = sources.find((s) => s.error);
  if (failed) return (
    <p>{failed.error} <button className="link-button" type="button" onClick={failed.refresh}>Try again</button></p>
  );
  if (sources.some((s) => s.loading && !s.data)) return <SkeletonRows rows={2} />;

  if (topic === "inbox" && inbox.data) {
    const { items, waiting } = inbox.data;
    return (
      <>
        <p>{waiting ? `You have ${waiting} ${waiting === 1 ? "reply" : "replies"} to review. Open a conversation to check the message and any suggested response.` : "You have no replies waiting for review."}</p>
        {items.map((r) => (
          <Link className="answer-record" key={r.id} href={`/replies?reply=${r.id}`}>
            <strong>{r.lead_company || r.lead_name || r.lead_email || "Unknown sender"}</strong>
            <span>{r.inbound_body}</span>
          </Link>
        ))}
        <Link className="text-link" href="/replies">Open replies</Link>
      </>
    );
  }
  if (topic === "research") {
    const search = research.data;
    if (!search) return <p>Complete a <Link href="/buyers">buyer search</Link> to see high-priority matches here.</p>;
    const high = search.results.filter((buyer) => buyer.priority === "high");
    return (
      <>
        <p>The latest completed search for {search.supplier.name} in {search.region} found {high.length} high-priority {high.length === 1 ? "buyer" : "buyers"}.</p>
        {high.slice(0, 3).map((buyer, index) => (
          <Link className="answer-record" key={index} href={`/buyers?search=${search.id}#buyer-${search.results.indexOf(buyer)}`}>
            <strong>{buyer.company}</strong><span>{buyer.why}</span>
          </Link>
        ))}
        <Link className="text-link" href={`/buyers?search=${search.id}`}>Review the evidence</Link>
      </>
    );
  }
  if (topic === "campaigns") {
    const top = campaigns.data?.filter((c) => c.counts.replied > 0).sort((a, b) => b.counts.replied - a.counts.replied).slice(0, 3);
    return (
      <>
        <p>{top?.length ? "These campaigns have the most buyers marked as replied, across all time." : "No campaign buyers are marked as replied yet."}</p>
        {top?.map((c) => (
          <Link className="answer-record" key={c.id} href={`/campaigns/${c.id}?tab=reports`}>
            <strong>{c.name}</strong><span>{c.counts.replied} replied · {c.counts.pushed} in sequence</span>
          </Link>
        ))}
        <Link className="text-link" href="/reports">Compare all campaigns</Link>
      </>
    );
  }
  if (topic === "audience") {
    return (
      <p>The HubSpot contact list sets the audience during setup. The buyer companies guide the example email.
        Review the Buyers tab in your <Link href="/campaigns">campaign</Link> before launch.</p>
    );
  }
  const tokens = billing?.tokens;
  return tokens ? (
    <p>You have {Math.max(0, tokens.cap - tokens.used).toLocaleString()} of {tokens.cap.toLocaleString()} tokens left this month.
      See your <Link href="/settings#ai-allowance">AI allowance</Link> for the reset date.</p>
  ) : <p>AI usage is currently unavailable. Check <Link href="/settings">Settings</Link> for updates.</p>;
}
