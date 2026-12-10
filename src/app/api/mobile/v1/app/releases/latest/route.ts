import { withUser } from "@/lib/mobile/http";
import { cachedJson } from "@/lib/mobile/http-cache";
import { latestRelease } from "@/lib/mobile/releases";

/**
 * GET /app/releases/latest — { release: { versionCode, versionName, notes, sizeBytes, sha256,
 * minSupported, publishedAt, downloadPath } | null }. The phone compares versionCode with its own
 * and offers the update. ETag-aware: unchanged → 304. Not cached in memory: releases are published
 * by a separate process (scripts/app-release-publish.ts), which this server can't tell to forget a copy.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = withUser(async (req) => cachedJson(req, { release: await latestRelease() }));
