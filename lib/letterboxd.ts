const LETTERBOXD_HOSTS = new Set(["letterboxd.com", "www.letterboxd.com"])
const REVIEW_PATH = /^\/([a-z0-9_]+)\/film\/([a-z0-9-]+)(?:\/(\d+))?\/?$/i

export function looksLikeHtml(text: string): boolean {
  return /<(?:!doctype\b|\/?[a-z][\w-]*(?=[\s/>]))/i.test(text)
}

/** Normalize a Letterboxd review URL while preserving numbered rewatches. */
export function normalizeLetterboxdUrl(value: string | null | undefined): string | null {
  if (value == null || value.trim() === "") return null

  let url: URL
  try {
    const trimmed = value.trim()
    url = trimmed.startsWith("/") && !trimmed.startsWith("//")
      ? new URL(trimmed, "https://letterboxd.com")
      : new URL(trimmed)
  } catch {
    throw new Error("Letterboxd URL is not a valid URL")
  }

  if (
    !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.port ||
    !LETTERBOXD_HOSTS.has(url.hostname.toLowerCase())
  ) {
    throw new Error("Letterboxd URL must use letterboxd.com")
  }

  const match = url.pathname.match(REVIEW_PATH)
  if (!match) {
    throw new Error(
      "Letterboxd URL must look like /username/film/movie-slug/ with an optional review number",
    )
  }

  const [, username, slug, reviewNumber] = match
  const suffix = reviewNumber ? `/${reviewNumber}` : ""
  return `https://letterboxd.com/${username.toLowerCase()}/film/${slug.toLowerCase()}${suffix}/`
}
