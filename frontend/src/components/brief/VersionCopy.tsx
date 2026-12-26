"use client";

import { useEffect, useRef, useState } from "react";

export function VersionCopy({ text, label, whole = false }: { text: string; label: string; whole?: boolean }) {
  const [status, setStatus] = useState("");
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setStatus("Copied!");
    } catch {
      setStatus("Copy failed. Select the text and copy manually.");
    }
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setStatus(""), 3000);
  }

  return (
    <button type="button" className={whole ? "version-copy whole-copy" : "version-copy"}
      title={label} aria-label={label} onClick={copy}>
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
        <rect x="8" y="8" width="13" height="13" rx="2.5" />
        <path d="M15 5V4a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h1" />
      </svg>
      {whole && "Copy version"}
      <span role="status">{status}</span>
    </button>
  );
}

export function VersionText({ draft, version }: { draft: string; version: number }) {
  const blocks = draft.split(/\r?\n(?:[ \t]*\r?\n)+/).filter((part) => part.trim());
  return (
    <div className="gz-version-text">
      {blocks.map((part, index) => (
        <div className="version-block" key={index}>
          <span>{part}</span>
          <VersionCopy text={part} label={`Copy ${index ? `paragraph ${index}` : "subject"} from version ${version}`} />
        </div>
      ))}
    </div>
  );
}
