import { getListenBrainzDashboard } from "../../lib/listenbrainz"
import { loadMusicDashboard } from "../../lib/music-dashboard"
import { createMusicSnapshotRepository } from "../../lib/music-snapshot"
import { json, methodNotAllowed } from "../_shared/http"
import type { AppPagesFunction } from "../types"

export const onRequest: AppPagesFunction = async (context) => {
  if (context.request.method !== "GET") return methodNotAllowed(["GET"])
  const username = context.env.LISTENBRAINZ_USERNAME?.trim()
  if (!username) {
    console.error("listenbrainz_username_missing")
    return json({ error: "Music is temporarily unavailable" }, { status: 503, headers: { "Cache-Control": "no-store" } })
  }
  try {
    const data = await loadMusicDashboard(
      username,
      () => getListenBrainzDashboard(username),
      createMusicSnapshotRepository(context.env.DATABASE_URL),
      (promise) => context.waitUntil(promise),
    )
    return json(data, {
      headers: { "Cache-Control": "no-cache", "X-Music-Fetched-At": String(data.fetchedAt) },
    })
  } catch {
    console.error("listenbrainz_unavailable")
    return json({ error: "Internal server error" }, { status: 500, headers: { "Cache-Control": "no-store" } })
  }
}
