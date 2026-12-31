import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest"
import { http, HttpResponse } from "msw/http"
import { setupServer } from "msw/node"
import { onRequest } from "@/functions/api/now-playing"
import { getListenBrainzDashboard } from "@/lib/listenbrainz"
import { musicDashboardSchema } from "@/lib/music-schema"

const api = "https://api.listenbrainz.org/1"
const username = "test listener"
const user = encodeURIComponent(username)
const artistId = "1c70a3fc-fa3c-4be1-8b55-c3192db8a884"
const releaseId = "f1418001-7f1e-46af-bfdb-95faeded8841"
const recordingId = "30d08f4c-d825-4ae1-b79c-44242cddd7c0"
const cover = { caa_id: 32916450708, caa_release_mbid: releaseId }
const artwork = `https://coverartarchive.org/release/${releaseId}/32916450708-250.jpg`
const spotifyLink = "https://open.spotify.com/track/123"
const completed = {
  listened_at: 1771414109,
  track_metadata: {
    track_name: "Completed track",
    artist_name: "Artist",
    release_name: "Album",
    mbid_mapping: { ...cover, recording_mbid: recordingId },
  },
}
const playing = {
  track_metadata: {
    track_name: "Live track",
    artist_name: "Artist",
    additional_info: { spotify_id: spotifyLink },
  },
}

const server = setupServer(
  http.get(`${api}/user/${user}/playing-now`, () =>
    HttpResponse.json({ payload: { playing_now: true, listens: [playing] } })),
  http.get(`${api}/user/${user}/listens`, ({ request }) => {
    expect(request.headers.has("Authorization")).toBe(false)
    expect(new URL(request.url).search).toBe("?count=8")
    return HttpResponse.json({ payload: { listens: [completed] } })
  }),
  http.get(`${api}/stats/user/${user}/artists`, ({ request }) => {
    expect(new URL(request.url).search).toBe("?range=month&count=5")
    return HttpResponse.json({ payload: { artists: [{ artist_name: "Artist", artist_mbid: artistId, listen_count: 9 }] } })
  }),
  http.get(`${api}/stats/user/${user}/releases`, ({ request }) => {
    expect(new URL(request.url).search).toBe("?range=month&count=6")
    return HttpResponse.json({ payload: { releases: [
      { ...cover, release_name: "Album", release_mbid: releaseId, artist_name: "Artist", listen_count: 8 },
    ] } })
  }),
)

beforeAll(() => server.listen({ onUnhandledFrame: "error" }))
afterEach(() => server.resetHandlers())
afterAll(() => server.close())

describe("ListenBrainz dashboard", () => {
  it("maps live playback, completed listens, and monthly rankings to the public dashboard", async () => {
    const data = await getListenBrainzDashboard(username)
    expect(data.username).toBe(username)
    expect(data.nowPlaying).toEqual({
      name: "Live track", artist: "Artist", album: "", image: null, url: spotifyLink, isPlaying: true, playedAt: null,
    })
    expect(data.lastTrack).toEqual({
      name: "Completed track", artist: "Artist", album: "Album", image: artwork,
      url: `https://musicbrainz.org/recording/${recordingId}`, isPlaying: false, playedAt: 1771414109,
    })
    expect(data.recentTracks).toEqual([data.nowPlaying, data.lastTrack])
    expect(data.topArtists).toEqual([{ name: "Artist", playcount: 9, image: null, url: `https://musicbrainz.org/artist/${artistId}` }])
    expect(data.topAlbums).toEqual([{
      name: "Album", artist: "Artist", playcount: 8, image: artwork, url: `https://musicbrainz.org/release/${releaseId}`,
    }])
  })

  it("loads a new account with no live track or calculated statistics", async () => {
    server.use(
      http.get(`${api}/user/${user}/playing-now`, () =>
        HttpResponse.json({ payload: { playing_now: true, listens: [] } })),
      http.get(`${api}/user/${user}/listens`, () => HttpResponse.json({ payload: { listens: [] } })),
      http.get(`${api}/stats/user/${user}/artists`, () => new HttpResponse(null, { status: 204 })),
      http.get(`${api}/stats/user/${user}/releases`, () => new HttpResponse(null, { status: 204 })),
    )
    await expect(getListenBrainzDashboard(username)).resolves.toMatchObject({
      nowPlaying: null, lastTrack: null, recentTracks: [], topArtists: [], topAlbums: [],
    })
  })

  it("rejects a malformed or failed section so it cannot overwrite the last good dashboard", async () => {
    server.use(http.get(`${api}/stats/user/${user}/releases`, () =>
      HttpResponse.json({ payload: { releases: [{ release_name: "Missing required data" }] } })))
    await expect(getListenBrainzDashboard(username)).rejects.toThrow()

    server.use(http.get(`${api}/stats/user/${user}/releases`, () => HttpResponse.json({}, { status: 429 })))
    await expect(getListenBrainzDashboard(username)).rejects.toThrow("HTTP 429")
  })

  it("uses the configured account and writes only to its ListenBrainz snapshot", async () => {
    const databaseUrl = "postgresql://test:test@ep-test.us-east-2.aws.neon.tech/test"
    const database = "https://api.us-east-2.aws.neon.tech/sql"
    let snapshotKey: string | undefined
    server.use(http.post(database, async ({ request }) => {
      const { params } = await request.json() as { params: string[] }
      snapshotKey = params[0]
      return HttpResponse.json({ fields: [], rows: [] })
    }))
    const work: Promise<unknown>[] = []
    const response = await onRequest({
      request: new Request("https://example.com/api/now-playing"),
      env: { LISTENBRAINZ_USERNAME: ` ${username} `, DATABASE_URL: databaseUrl },
      waitUntil: (promise: Promise<unknown>) => { work.push(promise) },
    } as Parameters<typeof onRequest>[0])
    expect(response.status).toBe(200)
    const dashboard = musicDashboardSchema.parse(await response.json())
    expect(dashboard).toMatchObject({ username, nowPlaying: { name: "Live track" } })
    expect(response.headers.get("X-Music-Fetched-At")).toBe(String(dashboard.fetchedAt))
    await Promise.all(work)
    expect(snapshotKey).toBe(`listenbrainz:${username}`)
  })
})
