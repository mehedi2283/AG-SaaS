"use client";

import { createContext, useCallback, useContext, useEffect, useState } from "react";

import { api, errorMessage, type ReplyPage } from "@/lib/api";

type Result<T> = { path: string; data?: T; error?: string; updated?: Date; loading: boolean };

// Local to the mounted workspace. A retry keeps the last successful result for the same resource.
export function useWorkspaceData<T>(path: string | null) {
  const [version, setVersion] = useState(0);
  const [result, setResult] = useState<Result<T> | null>(null);
  const refresh = useCallback(() => setVersion((v) => v + 1), []);

  useEffect(() => {
    if (!path) {
      setResult(null);
      return;
    }
    const controller = new AbortController();
    setResult((old) => ({ ...(old?.path === path ? old : {}), path, loading: true }));
    api<T>(path, { signal: controller.signal })
      .then((data) => {
        if (!controller.signal.aborted) setResult({ path, data, updated: new Date(), loading: false });
      })
      .catch((e) => {
        if (!controller.signal.aborted) {
          setResult((old) => ({ ...old, path, error: errorMessage(e), loading: false }));
        }
      });
    return () => controller.abort();
  }, [path, version]);

  const current = result?.path === path ? result : undefined;
  return { ...current, loading: current?.loading ?? Boolean(path), refresh };
}

export const InboxContext = createContext<ReturnType<typeof useWorkspaceData<ReplyPage>> | null>(null);

export function useInbox() {
  const inbox = useContext(InboxContext);
  if (!inbox) throw new Error("useInbox needs the workspace shell");
  return inbox;
}

export function initials(name: string) {
  return name.trim().split(/[\s._-]+/).slice(0, 2).map((word) => word[0]).join("").toUpperCase();
}

export function accountName(email: string | null) {
  const local = email?.split("@")[0].split("+")[0] ?? "";
  const parts = local.split(/[._-]/);
  if (!parts.every((word) => /^\p{L}+$/u.test(word)) || /^(admin|info|support|sales|contact|team|hello)$/i.test(parts[0])) {
    return null;
  }
  return parts.map((word) => word[0].toUpperCase() + word.slice(1)).join(" ");
}
