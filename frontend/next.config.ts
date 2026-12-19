import type { NextConfig } from "next";

// The browser calls /api/*, which Next forwards to the Gazi API, so there's no cross-origin setup.
const apiUrl = process.env.GAZI_API_URL ?? "http://localhost:8000";

const config: NextConfig = {
  reactStrictMode: true,
  output: "standalone", // the production image runs node server.js (frontend/Dockerfile)
  poweredByHeader: false,
  // Set when this build is served under a path, e.g. "/v2" for the previous version kept beside the new one.
  basePath: process.env.NEXT_PUBLIC_BASE_PATH || undefined,
  async rewrites() {
    return [{ source: "/api/:path*", destination: `${apiUrl}/:path*` }];
  },
};

export default config;
