import { musicDashboardSchema, type MusicDashboard } from "./music-schema"

export interface MusicSnapshotRepository {
  read(username: string): Promise<MusicDashboard | null>
  write(data: MusicDashboard): Promise<void>
}

export async function loadMusicDashboard(
  username: string,
  load: () => Promise<MusicDashboard>,
  snapshots: MusicSnapshotRepository,
  runInBackground: (promise: Promise<unknown>) => void,
): Promise<MusicDashboard> {
  // runInBackground uses context.waitUntil to update the backup without delaying the response.
  try {
    const data = musicDashboardSchema.parse(await load())
    runInBackground(snapshots.write(data).catch(() => { console.error("music_snapshot_write_failed") }))
    return data
  } catch {
    const saved = await snapshots.read(username)
    if (!saved) throw new Error("No music snapshot available")
    // Keep the saved timestamp, but turn off live playback.
    return {
      ...saved,
      nowPlaying: null,
      lastTrack: saved.nowPlaying ? { ...saved.nowPlaying, isPlaying: false } : saved.lastTrack,
      recentTracks: saved.recentTracks.map((track) => ({ ...track, isPlaying: false })),
    }
  }
}
