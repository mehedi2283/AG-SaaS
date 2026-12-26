import { development } from "@/lib/base";
import type { Metadata } from "next";
import type { ReactNode } from "react";

import "@fontsource/schibsted-grotesk/400.css";
import "@fontsource/schibsted-grotesk/500.css";
import "@fontsource/schibsted-grotesk/600.css";
import "@fontsource/schibsted-grotesk/700.css";
import "@fontsource-variable/source-serif-4";
import "./globals.css";

export const metadata: Metadata = {
  title: { default: development ? "Development · Gazi" : "Gazi", template: "%s – Gazi" },
  description: "Outreach to overseas buyers, with replies you approve.",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        {development && (
          <div style={{ padding: "6px 12px", textAlign: "center", background: "#ffdf97", color: "#492c07", fontSize: 13 }}>
            <strong>Development</strong> · Real emails and CRM updates are enabled
          </div>
        )}
        {children}
      </body>
    </html>
  );
}
