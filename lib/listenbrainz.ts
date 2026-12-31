import { z } from "zod"
import type { MusicDashboard } from "./music-schema"
import type { Track } from "./music-types"

const API = "https://api.listenbrainz.org/1"
const mbid = z.string().uuid()
const optionalText = z.string().nullish()
const cover = z.object({
  caa_id: z.number().int().positive().or(z.string().regex(/^\d+$/)).nullish(),
  caa_release_mbid: optionalText,
})
const trackMetadata = z.object({
  artist_name: z.string(),
  track_name: z.string(),
  release_name: optionalText,
  mbid_mapping: cover.extend({
    recording_mbid: optionalText,
    url_rels: z.array(z.object({ type: z.string(), url: z.string() })).nullish(),
  }).nullish(),
  additional_info: z.object({
    origin_url: optionalText,
    recording_mbid: optionalText,
    spotify_id: optionalText,
  }).nullish(),
})

const nowPlayingPayload = z.object({ listens: z.array(z.object({ track_metadata: trackMetadata })) })
const recentPayload = z.object({ listens: z.array(z.object({
  track_metadata: trackMetadata,
  listened_at: z.number().int().positive(),
})) })
const artistPayload = z.object({ artists: z.array(z.object({
  artist_name: z.string(),
  artist_mbid: optionalText,
  listen_count: z.number().int().nonnegative(),
})) })
const releasePayload = z.object({ releases: z.array(cover.extend({
  artist_name: z.string(),
  release_name: z.string(),
  release_mbid: optionalText,
  listen_count: z.number().int().nonnegative(),
})) })

function coverArt(metadata: z.infer<typeof cover> | null | undefined) {
  if (!metadata?.caa_id || !mbid.safeParse(metadata.caa_release_mbid).success) return null
  return `https://coverartarchive.org/release/${metadata.caa_release_mbid}/${metadata.caa_id}-250.jpg`
}

function musicBrainzUrl(type: "recording" | "artist" | "release", id: string | null | undefined) {
  return mbid.safeParse(id).success ? `https://musicbrainz.org/${type}/${id}` : null
}

function streamingUrl(value: string | null | undefined) {
  if (!value) return null
  try {
    const url = new URL(value)
    return url.protocol === "https:" && !url.username && !url.password ? url.href : null
  } catch {
    return null
  }
}

function toTrack(metadata: z.infer<typeof trackMetadata>, playedAt: number | null): Track {
  const mapping = metadata.mbid_mapping
  const info = metadata.additional_info
  const streamingLinks = mapping?.url_rels?.filter(({ type }) => type === "streaming" || type === "free streaming") ?? []
  const linkedStream = streamingLinks.map(({ url }) => streamingUrl(url)).find(Boolean)
  return {
    name: metadata.track_name,
    artist: metadata.artist_name,
    album: metadata.release_name ?? "",
    image: coverArt(mapping),
    url: streamingUrl(info?.spotify_id) ?? streamingUrl(info?.origin_url) ?? linkedStream
      ?? musicBrainzUrl("recording", mapping?.recording_mbid)
      ?? musicBrainzUrl("recording", info?.recording_mbid),
    isPlaying: playedAt === null,
    playedAt,
  }
}

async function getPayload<T>(path: string, schema: z.ZodType<T>, empty?: T): Promise<T> {
  const response = await fetch(`${API}${path}`, {
    headers: { "User-Agent": "PiyushKomaliPortfolio/1.0 (https://piyushkomali.com/music/)" },
    signal: AbortSignal.timeout(8_000),
  })
  if (response.status === 204 && empty !== undefined) return empty
  if (!response.ok) throw new Error(`ListenBrainz returned HTTP ${response.status}`)
  const { payload } = z.object({ payload: z.unknown() }).parse(await response.json())
  return schema.parse(payload)
}

export async function getListenBrainzDashboard(username: string): Promise<MusicDashboard> {
  const user = encodeURIComponent(username)
  const [playing, recent, topArtists, topReleases] = await Promise.all([
    getPayload(`/user/${user}/playing-now`, nowPlayingPayload),
    getPayload(`/user/${user}/listens?count=8`, recentPayload),
    getPayload(`/stats/user/${user}/artists?range=month&count=5`, artistPayload, { artists: [] }),
    getPayload(`/stats/user/${user}/releases?range=month&count=6`, releasePayload, { releases: [] }),
  ])

  const playingTrack = playing.listens[0]
  const nowPlaying = playingTrack ? toTrack(playingTrack.track_metadata, null) : null
  const completed = recent.listens.map(({ track_metadata, listened_at }) => toTrack(track_metadata, listened_at))
  return {
    username,
    nowPlaying,
    lastTrack: completed[0] ?? null,
    recentTracks: nowPlaying ? [nowPlaying, ...completed].slice(0, 8) : completed,
    topArtists: topArtists.artists.map((artist) => ({
      name: artist.artist_name,
      playcount: artist.listen_count,
      url: musicBrainzUrl("artist", artist.artist_mbid),
      image: null,
    })),
    topAlbums: topReleases.releases.map((release) => ({
      name: release.release_name,
      artist: release.artist_name,
      playcount: release.listen_count,
      url: musicBrainzUrl("release", release.release_mbid),
      image: coverArt(release),
    })),
    fetchedAt: Date.now(),
  }
}
