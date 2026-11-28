import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest"
import { http, HttpResponse } from "msw/http"
import { setupServer } from "msw/node"
import { importReviewsSchema, onRequest } from "@/functions/api/chat"
import { makeSessionCookie } from "@/lib/auth"
import { parseLetterboxdHtml } from "@/lib/letterboxd-html"

const server = setupServer()
beforeAll(() => server.listen({ onUnhandledFrame: "error" }))
afterEach(() => server.resetHandlers())
afterAll(() => server.close())

const baseUrl = "/reviewer/film/the-odyssey-2026/"
const url = (suffix = "") => `${baseUrl}${suffix}`
const absolute = (suffix = "") => `https://letterboxd.com${url(suffix)}`
const today = "2026-11-25"

function entry(path: string | null, prose: string, contextPath = path) {
  return `<article class="production-viewing" data-object-name="review">
    <a class="frame" href="/film/the-odyssey-2026/">Poster</a>
    <h2 class="primaryname"><a ${path === null ? "" : `href="${path}"`}>The Odyssey</a></h2>
    <span class="releasedate">2026</span>
    <span class="inline-rating"><svg aria-label="★★★★½"></svg></span>
    <span class="content-reactions-strip"><svg class="inline-liked"></svg></span>
    <span class="attribution-detail"><a class="context" ${contextPath === null ? "" : `href="${contextPath}"`}>Rewatched</a></span>
    <time class="timestamp" datetime="2026-08-09"></time>
    <div class="js-review-body"><p>${prose}</p><p>Second paragraph.</p></div>
  </article>`
}

async function send(html: string) {
  const env = { ADMIN_SESSION_SECRET: "local-test-secret", DATABASE_URL: "postgresql://test:test@ep-test.us-east-2.aws.neon.tech/test", TMDB_API_KEY: "fake" }
  const cookie = await makeSessionCookie(env.ADMIN_SESSION_SECRET)
  const response = await onRequest({
    env,
    request: new Request("https://example.com/api/chat", {
      method: "POST",
      headers: { Cookie: `pk_admin=${cookie}` },
      body: JSON.stringify({ messages: [{ id: "1", role: "user", parts: [{ type: "text", text: html }] }] }),
    }),
  } as Parameters<typeof onRequest>[0])
  expect(response.status).toBe(200)
  const chunks = (await response.text()).split("\n").flatMap((line) =>
    line.startsWith("data: {") ? [JSON.parse(line.slice(6))] : [],
  )
  const output = chunks.find((chunk) => chunk.type === "data-review-import")
  expect(output).toBeDefined()
  return output.data
}

function observeWrites(duplicateIndexes: number[] = []) {
  const writes: unknown[][] = []
  server.use(http.post("https://api.us-east-2.aws.neon.tech/sql", async ({ request }) => {
    const { queries } = await request.json() as { queries: { query: string; params: unknown[] }[] }
    const results = queries.map(({ query, params }, index) => {
      expect(query).toContain("ON CONFLICT (letterboxd_url)")
      writes.push(params)
      return {
        fields: [
          { name: "title", dataTypeID: 25 },
          { name: "letterboxd_url", dataTypeID: 25 },
        ],
        rows: duplicateIndexes.includes(index) ? [] : [[params[0], params[9]]],
      }
    })
    return HttpResponse.json({ results })
  }))
  return writes
}

function movie(overrides = {}) {
  return { id: 1368337, title: "The Odyssey", release_date: "2026-07-15", popularity: 400, ...overrides }
}

function tmdb(...results: unknown[]) {
  const lookups: string[] = []
  server.use(http.get("https://api.themoviedb.org/3/search/movie", ({ request }) => {
    lookups.push(new URL(request.url).searchParams.get("query") ?? "")
    return HttpResponse.json({ results })
  }))
  return lookups
}

describe("Letterboxd HTML through the admin chat endpoint", () => {
  it("keeps numbered reviews and separate prose, and skips a normalized repeat", async () => {
    tmdb(movie({ poster_path: null }), movie({ id: 1234, popularity: 15 }))
    const writes = observeWrites()
    const original = entry(url(), "First viewing &amp; review.")
    const html = original + entry(url("1/"), "First rewatch.") + entry(url("2/"), "Second rewatch.") +
      entry("http://www.letterboxd.com/Reviewer/film/The-Odyssey-2026?from=activity", "Duplicate.")
    const result = await send(html)
    expect(result.created.map((review: { letterboxd_url: string }) => review.letterboxd_url)).toEqual([
      absolute(), absolute("1/"), absolute("2/"),
    ])
    expect(result.duplicates).toEqual([{ title: "The Odyssey", letterboxd_url: absolute() }])
    expect(result.failed).toEqual([])
    expect(writes.map((params) => String(params[6]).split("\n")[0])).toEqual([
      "First viewing & review.", "First rewatch.", "Second rewatch.",
    ])
    const [first] = writes
    expect([first[2], first[10], first[4], first[3]]).toEqual([null, "1368337", "true", "4.5"])
  })

  it.each([
    entry(null, "No review link."),
    entry("https://example.com/reviewer/film/the-odyssey/", "Bad host."),
    entry(url("1/"), "Ambiguous.", url("2/")),
  ])("blocks the entire batch before lookup when one entry lacks a usable permalink", async (badEntry) => {
    const lookup = tmdb(movie())
    const writes = observeWrites()
    const result = await send(entry(url(), "Valid.") + badEntry)
    expect(result.error).toContain("The Odyssey (entry 2) needs one valid Letterboxd review URL")
    expect(lookup).toEqual([])
    expect(writes).toEqual([])
  })

  it.each([
    { movies: [] },
    { movies: [movie({ id: 0 })] },
    { movies: [movie({ title: "Another film" })] },
    { movies: [movie(), movie({ id: 1234, popularity: 350 })] },
  ])("prevents an unidentified movie from reaching the repository", async ({ movies }) => {
    tmdb(...movies)
    const writes = observeWrites()
    const result = await send(entry(url(), "No match."))
    expect(result).toEqual({
      created: [],
      duplicates: [],
      failed: [{ title: "The Odyssey", letterboxd_url: absolute() }],
    })
    expect(writes).toEqual([])
  })

  it("checks alternate release dates and reports failures alongside successful imports", async () => {
    server.use(
      http.get("https://api.themoviedb.org/3/search/movie", ({ request }) => {
        const title = new URL(request.url).searchParams.get("query")
        return HttpResponse.json({
          results: title === "The Odyssey" ? [movie({ release_date: "2027-01-10" })] : [],
        })
      }),
      http.get("https://api.themoviedb.org/3/movie/1368337/release_dates", () => HttpResponse.json({
        results: [{ release_dates: [{ release_date: "2026-10-01T00:00:00Z" }] }],
      })),
    )
    const writes = observeWrites()
    const noMatch = entry(url("1/"), "No match.").replace(">The Odyssey<", ">Unmatched Film<")
    const result = await send(entry(url(), "Festival review.") + noMatch)
    expect(result.created).toEqual([{ title: "The Odyssey", letterboxd_url: absolute() }])
    expect(result.failed).toEqual([{ title: "Unmatched Film", letterboxd_url: absolute("1/") }])
    expect(writes.map((params) => [params[1], params[9], params[10]])).toEqual([
      ["2026", absolute(), "1368337"],
    ])
  })

  it("reports a database URL conflict and saves a different rewatch", async () => {
    tmdb(movie())
    observeWrites([0])
    const result = await send(entry(url(), "Already saved.") + entry(url("1/"), "Different."))
    expect(result.created).toEqual([{ title: "The Odyssey", letterboxd_url: absolute("1/") }])
    expect(result.duplicates).toEqual([{ title: "The Odyssey", letterboxd_url: absolute() }])
  })

  it("rejects URL-less or generic-film tool inputs too", () => {
    const review = parseLetterboxdHtml(entry(url(), "Review."), today)?.reviews?.[0]
    expect(importReviewsSchema.safeParse({ reviews: [review] }).success).toBe(true)
    for (const letterboxd_url of [undefined, null, "", "https://letterboxd.com/film/the-odyssey-2026/"]) {
      expect(importReviewsSchema.safeParse({ reviews: [{ ...review, letterboxd_url }] }).success).toBe(false)
    }
  })
})
