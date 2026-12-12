"use client";

import { useEffect, useMemo, useState } from "react";

import { FindBuyers, type BuyerOptions, type BuyersClient } from "@/components/buyers/FindBuyers";
import { api, errorMessage, uploadFile } from "@/lib/api";
import { useWorkspace } from "@/lib/workspace";

const BASE = "/v1/buyer-searches";

export default function BuyersPage() {
  const { can, toast } = useWorkspace();
  const [options, setOptions] = useState<BuyerOptions | null>(null);
  const client = useMemo<BuyersClient>(
    () => ({
      get: (path) => api(`${BASE}${path}`),
      post: (path, body) => api(`${BASE}${path}`, { method: "POST", body: body === undefined ? undefined : JSON.stringify(body) }),
      upload: (path, file) => uploadFile(`${BASE}${path}`, file),
      del: (path) => api(`${BASE}${path}`, { method: "DELETE" }),
    }),
    [],
  );

  useEffect(() => {
    api<BuyerOptions>(`${BASE}/options`)
      .then(setOptions)
      .catch((e) => toast(errorMessage(e), "error"));
  }, [toast]);

  return (
    <div className="page page-wide">
      <header className="page-head">
        <div>
          <h1 className="title">Find buyers</h1>
          <p className="lede">
            Gazi reads the supplier&apos;s catalogues and searches the web for companies in a region that import or
            would buy these products: import records, websites, directories and news. It takes 5 to 15 minutes.
          </p>
        </div>
      </header>
      <FindBuyers options={options} client={client} notify={toast} canEdit={can("member")} />
    </div>
  );
}
