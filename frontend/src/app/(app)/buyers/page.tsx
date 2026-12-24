"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Suspense } from "react";

import { Icon } from "@/components/Icon";
import { SkeletonRows } from "@/components/Skeleton";
import { FindBuyers, type BuyerOptions, type BuyersClient } from "@/components/buyers/FindBuyers";
import { api, uploadFile } from "@/lib/api";
import { useWorkspace } from "@/lib/workspace";
import { useWorkspaceData } from "@/lib/workspace-data";

const BASE = "/v1/buyer-searches";
const client: BuyersClient = {
  get: (path) => api(`${BASE}${path}`),
  post: (path, body) => api(`${BASE}${path}`, { method: "POST", body: body === undefined ? undefined : JSON.stringify(body) }),
  upload: (path, file) => uploadFile(`${BASE}${path}`, file),
  del: (path) => api(`${BASE}${path}`, { method: "DELETE" }),
};

export default function BuyersPage() {
  return (
    <div className="page page-wide research-page">
      <header className="page-head">
        <div>
          <h1 className="title">Find buyers</h1>
          <p className="lede">Search a market for companies that buy your supplier’s products. Most searches take 5 to 15 minutes.</p>
        </div>
        <Link className="btn" href="/suppliers"><Icon name="supplier" />Suppliers</Link>
      </header>
      <Suspense fallback={<SkeletonRows />}><Research /></Suspense>
    </div>
  );
}

function Research() {
  const { can, toast } = useWorkspace();
  const params = useSearchParams();
  const supplier = params.get("supplier") ?? "";
  const search = params.get("search") ?? "";
  const { data, error, refresh } = useWorkspaceData<BuyerOptions>(`${BASE}/options`);
  return (
    <>
      {error && <p className="notice notice-error">{error} <button className="link-button" onClick={refresh}>Try again</button></p>}
      {!data && !error && can("member") && <SkeletonRows rows={2} />}
      {data && !data.hubspot_connected && (
        <div className="panel hubspot-prompt">
          <span className="icon-tile"><Icon name="plug" /></span>
          <div><h2>Connect HubSpot to start research</h2>
            <p className="muted">{can("admin") ? "Connect your supplier list in Settings." : "Ask your workspace admin to connect your supplier list."}</p>
          </div>
          {can("admin") && <Link className="btn" href="/settings">Open settings</Link>}
        </div>
      )}
      <FindBuyers key={JSON.stringify([supplier, search])} options={data?.hubspot_connected ? data : null}
        client={client} notify={toast} canEdit={can("member")} start={{ supplier, search }} />
    </>
  );
}
