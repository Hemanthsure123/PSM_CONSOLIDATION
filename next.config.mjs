/** @type {import('next').NextConfig} */
const nextConfig = {
  // Puppeteer, the BigQuery SDK, and googleapis are heavy native/Node-only
  // packages. Keeping them external prevents Next from trying to bundle them
  // into the server build (which breaks Chromium resolution and bloats output).
  experimental: {
    // instrumentation.ts: starts the sheet automation's background worker when the server boots.
    instrumentationHook: true,
    serverComponentsExternalPackages: [
      "puppeteer",
      "puppeteer-core",
      "@google-cloud/bigquery",
      "googleapis",
      "tar-stream",
      // Candidate Bucketing's LangGraph workflow — Node-only, loaded as-is at runtime.
      "@langchain/langgraph",
      "@langchain/core",
      // Companies' Excel export / import (PSM 1.12.0): Node streams and zip, loaded as-is.
      "exceljs",
    ],
    // Assignment Evaluation uploads the assignment PDF through a server action.
    serverActions: {
      bodySizeLimit: "20mb",
    },
  },
  // No "X-Powered-By: Next.js", and the usual security headers on every response (the site holds
  // candidate data; it is never framed, never sniffed, and only reached over HTTPS).
  poweredByHeader: false,
  // The app uses no next/image: the image optimizer (/_next/image, open without sign-in by design)
  // is switched off so it answers 404 before any processing — it carries several Next.js
  // advisories (remote code execution with SVG / AVIF, DoS, cache confusion) on the 14.x line.
  images: { unoptimized: true },
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "Strict-Transport-Security", value: "max-age=31536000; includeSubDomains" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
        ],
      },
    ];
  },
};

export default nextConfig;
