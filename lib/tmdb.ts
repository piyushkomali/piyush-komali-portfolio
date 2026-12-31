/**
 * Minimal TMDB helper. Uses TMDB v3 API with an API key.
 * Free key: https://www.themoviedb.org/settings/api
 *
 * The caller supplies a TMDB v3 API key (not the read-access token).
 */

export type TmdbMovie = {
  id: number
  title: string
  year: number | null
  poster_url: string | null
  overview: string | null
}

function matchableTitle(title: string): string {
  return title.normalize("NFKD").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "")
}

const TMDB_API = "https://api.themoviedb.org/3"
const IMG_BASE = "https://image.tmdb.org/t/p/w300"

async function hasReleaseInYear(key: string, id: number, year: number): Promise<boolean> {
  const res = await fetch(`${TMDB_API}/movie/${id}/release_dates?${new URLSearchParams({ api_key: key })}`)
  if (!res.ok) return false
  const data = await res.json() as { results?: { release_dates: { release_date: string }[] }[] }
  return data.results?.some((region) =>
    region.release_dates.some((release) => release.release_date.startsWith(`${year}-`)),
  ) ?? false
}

export async function searchMovie(
  key: string | undefined,
  query: string,
  year?: number | null,
): Promise<TmdbMovie | null> {
  if (!key) return null

  const params = new URLSearchParams({
    api_key: key,
    query,
    include_adult: "false",
    language: "en-US",
    page: "1",
  })
  if (year) params.set("year", String(year))

  try {
    // This helper runs in a Cloudflare Pages Function, not the Next.js server
    // runtime. Avoid Next-only fetch options such as `next.revalidate` here.
    const res = await fetch(`${TMDB_API}/search/movie?${params}`)
    if (!res.ok) return null
    const data = (await res.json()) as {
      results?: Array<{
        id: number
        title: string
        original_title?: string
        popularity?: number
        release_date?: string
        poster_path?: string | null
        overview?: string
      }>
    }
    const title = matchableTitle(query)
    const matches = (data.results ?? []).filter((movie) => {
      const releaseYear = Number(movie.release_date?.slice(0, 4))
      return title &&
        Number.isInteger(movie.id) && movie.id > 0 && movie.id <= 2_147_483_647 &&
        (!year || Math.abs(releaseYear - year) <= 1) &&
        [movie.title, movie.original_title].some((name) => name && matchableTitle(name) === title)
    })
    matches.sort((a, b) => (b.popularity ?? 0) - (a.popularity ?? 0))
    const [hit, next] = matches
    if (!hit) return null

    // Same-title results are common. Only resolve them automatically when one clearly leads.
    const popularity = hit.popularity ?? 0
    if (next && popularity <= Math.max(1, (next.popularity ?? 0) * 4)) return null

    const releaseYear = hit.release_date ? Number(hit.release_date.slice(0, 4)) : null
    // Letterboxd can use a festival premiere year while TMDb shows a later wide release.
    if (year && releaseYear !== year && !(await hasReleaseInYear(key, hit.id, year))) return null

    return {
      id: hit.id,
      title: hit.title,
      year: releaseYear,
      poster_url: hit.poster_path ? `${IMG_BASE}${hit.poster_path}` : null,
      overview: hit.overview ?? null,
    }
  } catch {
    return null
  }
}
