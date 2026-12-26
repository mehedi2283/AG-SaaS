"use client";

import { useEffect } from "react";

export default function GmailCallback() {
  useEffect(() => {
    const query = new URLSearchParams(location.search);
    const state = query.get("state");
    if (!state) return;
    history.replaceState(null, "", location.pathname);
    const channel = new BroadcastChannel("gmail-" + state);
    channel.postMessage({ code: query.get("code") });
    channel.close();
    window.close();
  }, []);
  return <main className="page">Return to GaziAI to check your Gmail connection.</main>;
}
