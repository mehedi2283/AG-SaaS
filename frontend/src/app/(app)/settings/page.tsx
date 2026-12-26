"use client";

import { useEffect, useState } from "react";

import { AiSettings } from "@/components/settings/AiSettings";
import { BillingSection } from "@/components/settings/BillingSection";
import { ClientLinks } from "@/components/settings/ClientLinks";
import { ConnectedAccounts } from "@/components/settings/ConnectedAccounts";
import { development } from "@/lib/base";
import { DotSettings } from "@/components/settings/DotSettings";
import { Senders } from "@/components/settings/Senders";
import { WebhookAddresses } from "@/components/settings/WebhookAddresses";
import { useWorkspace } from "@/lib/workspace";

const ROLE_LABEL = { owner: "Owner", admin: "Admin", member: "Member", viewer: "Viewer" } as const;

export default function SettingsPage() {
  const { active, can, me } = useWorkspace();
  const isAdmin = can("admin");

  const [hash, setHash] = useState("");
  const owner = active?.role === "owner" && !me.logged_in_as;
  const dot = owner && hash === "#dot";

  useEffect(() => {
    const sync = () => setHash(window.location.hash);
    sync();
    window.addEventListener("hashchange", sync);
    return () => window.removeEventListener("hashchange", sync);
  }, []);

  useEffect(() => {
    if (hash === "#ai-allowance") document.getElementById("ai-allowance")?.scrollIntoView();
  }, [hash]);

  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1 className="title">Settings</h1>
          <p className="lede">Manage connections and preferences for {active?.name ?? "this workspace"}.</p>
        </div>
      </header>

      {owner && (
        <nav className="tabs settings-nav" aria-label="Workspace settings">
          <a href="#general" className="tab" aria-current={!dot ? "page" : undefined}>General</a>
          <a href="#dot" className="tab" aria-current={dot ? "page" : undefined}>Dot (MCP)</a>
        </nav>
      )}
      {dot && (development ? (
        <section className="section">
          <h2 className="section-title">Dot (MCP)</h2>
          <p className="row-desc">Dot stays connected to the production workspace. Development has separate records and uses real provider accounts.</p>
        </section>
      ) : <DotSettings key={active.tenant_id} />)}
      <div hidden={dot}>
        {isAdmin ? (
          <>
            <ConnectedAccounts />
            <Senders />
            <WebhookAddresses />
            <ClientLinks />
          </>
        ) : (
          <p className="notice notice-plain">Only admins can see and change connected accounts.</p>
        )}

        <AiSettings />

        <BillingSection />

        <section className="section">
          <div className="section-head">
            <h2 className="section-title">Workspace</h2>
          </div>
          <dl className="facts">
            <dt>Name</dt>
            <dd>{active?.name}</dd>
            <dt>Address</dt>
            <dd>{active?.slug}</dd>
            <dt>Your role</dt>
            <dd>{active ? ROLE_LABEL[active.role] : ""}</dd>
          </dl>
        </section>
      </div>
    </div>
  );
}
