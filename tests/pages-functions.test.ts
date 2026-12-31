import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest"
import { http, HttpResponse } from "msw/http"
import { setupServer } from "msw/node"
import { splitSavedReviewTitles } from "@/lib/review-delete-matching"
import { makeSessionCookie } from "@/lib/auth"

import { onRequest as chat } from "@/functions/api/chat"
import { handleReviewsRequest } from "@/functions/api/reviews"
import { createReviewRepository } from "@/lib/db"
import { onRequest as protectAdmin } from "@/functions/admin/[[path]]"

const databaseUrl = "postgresql://test:test@ep-test.us-east-2.aws.neon.tech/test"
const databaseEndpoint = "https://api.us-east-2.aws.neon.tech/sql"
const server = setupServer()

beforeAll(() => server.listen({ onUnhandledFrame: "error" }))
afterEach(() => server.resetHandlers())
afterAll(() => server.close())

const env = {
  AI: {} as Ai,
  DATABASE_URL: "postgresql://example.invalid/db",
  ADMIN_PASSWORD: "password",
  ADMIN_SESSION_SECRET: "test-secret",
}

describe("public reviews function", () => {
  it("returns a successful empty collection", async () => {
    server.use(http.post(databaseEndpoint, async ({ request }) => {
      const query = await request.json() as { query: string; params: unknown[] }
      expect(query.query).toContain("FROM reviews")
      expect(query.params).toEqual(["200"])
      return HttpResponse.json({ fields: [], rows: [] })
    }))
    const response = await handleReviewsRequest(
      new Request("https://example.com/api/reviews"),
      createReviewRepository(databaseUrl),
    )
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ reviews: [] })
    expect(response.headers.get("Cache-Control")).toBe(
      "public, max-age=60, s-maxage=60, stale-while-revalidate=300",
    )
  })

  it("returns a stable 503 without leaking database details", async () => {
    let databaseRequested = false
    server.use(http.post(databaseEndpoint, () => {
      databaseRequested = true
      return HttpResponse.json({ message: "secret connection details" }, { status: 400 })
    }))
    const response = await handleReviewsRequest(
      new Request("https://example.com/api/reviews"),
      createReviewRepository(databaseUrl),
    )
    expect(response.status).toBe(503)
    expect(databaseRequested).toBe(true)
    expect(response.headers.get("Cache-Control")).toBe("no-store")
    expect(await response.json()).toEqual({
      reviews: [],
      error: {
        code: "reviews_unavailable",
        message: "Reviews are temporarily unavailable",
      },
    })
  })

  it("returns 503 when the database URL is missing", async () => {
    const response = await handleReviewsRequest(
      new Request("https://example.com/api/reviews"),
      createReviewRepository(""),
    )
    expect(response.status).toBe(503)
  })
})

describe("admin static route protection", () => {
  it("allows the login page with a trailing slash", async () => {
    server.use(http.get("https://example.com/admin/login/", () => HttpResponse.text("login")))
    const next = () => fetch("https://example.com/admin/login/")
    const response = await protectAdmin({
      request: new Request("https://example.com/admin/login/"),
      env,
      next,
    } as Parameters<typeof protectAdmin>[0])
    expect(await response.text()).toBe("login")
  })

  it("redirects an unauthenticated admin request", async () => {
    const response = await protectAdmin({
      request: new Request("https://example.com/admin/"),
      env,
      next: async (): Promise<Response> => { throw new Error("Unauthenticated requests must not reach static assets") },
    } as Parameters<typeof protectAdmin>[0])
    expect(response.status).toBe(302)
    expect(response.headers.get("location")).toBe(
      "https://example.com/admin/login?next=%2Fadmin%2F",
    )
  })

  it("allows a valid signed session", async () => {
    const session = await makeSessionCookie(env.ADMIN_SESSION_SECRET)
    server.use(http.get("https://example.com/admin/", () => HttpResponse.text("admin")))
    const next = () => fetch("https://example.com/admin/")
    const response = await protectAdmin({
      request: new Request("https://example.com/admin/", {
        headers: { Cookie: `pk_admin=${session}` },
      }),
      env,
      next,
    } as Parameters<typeof protectAdmin>[0])
    expect(await response.text()).toBe("admin")
  })
})


type SqlQuery = { query: string; params: string[] }

function respondToReviewQueries(
  request: SqlQuery | { queries: SqlQuery[] },
  run: (query: SqlQuery) => object,
) {
  return HttpResponse.json("queries" in request ? { results: request.queries.map(run) } : run(request))
}

it("runs one lookup and one delete tool per title in a single admin chat turn", async () => {
  const saved = new Map([
    ["moneyball", ["1"]],
    ["se7en", ["2"]],
    ["themachinist", ["3", "4"]],
  ])
  const deleted: string[] = []
  const fields = ["id", "title", "year", "watched_on", "letterboxd_url"]
    .map((name) => ({ name, dataTypeID: 25 }))

  const batchedLookups: number[] = []
  server.use(http.post(databaseEndpoint, async ({ request }) => {
    const body = await request.json() as SqlQuery | { queries: SqlQuery[] }
    if ("queries" in body) batchedLookups.push(body.queries.length)
    return respondToReviewQueries(body, ({ query, params }) => {
      if (query.includes("DELETE FROM reviews")) {
        deleted.push(params[0])
        return { fields: fields.slice(0, 1), rows: [[params[0]]] }
      }
      if (query.includes("SELECT DISTINCT title")) {
        return { fields: [fields[1]], rows: [...saved.keys()].map((title) => [title]) }
      }
      const keys = params[0]
      const entry = [...saved].find(([key]) => keys.includes(`"${key}"`))
      return { fields, rows: entry?.[1].map((id, index) => [id, entry[0], null, `2026-08-0${index + 1}`, null]) ?? [] }
    })
  }))

  const session = await makeSessionCookie(env.ADMIN_SESSION_SECRET)
  const response = await chat({
    env: { ...env, DATABASE_URL: databaseUrl },
    request: new Request("https://example.com/api/chat", {
      method: "POST",
      headers: { Cookie: `pk_admin=${session}` },
      body: JSON.stringify({ messages: [{
        id: "multi-delete",
        role: "user",
        parts: [{ type: "text", text: "delete moneyball, seven, the machinist and tenet" }],
      }] }),
    }),
  } as Parameters<typeof chat>[0])

  const chunks = (await response.text()).split("\n")
    .flatMap((line) => line.startsWith("data: {") ? [JSON.parse(line.slice(6))] : [])
  expect(chunks.filter((chunk) => chunk.type === "tool-input-available").map((chunk) => chunk.toolName))
    .toEqual(["listReviews", "deleteReview", "deleteReview", "deleteReview", "deleteReview"])
  expect(chunks.filter((chunk) => chunk.type === "tool-output-available").slice(1).map((chunk) => chunk.output.status))
    .toEqual(["deleted", "deleted", "ambiguous", "absent"])
  expect(deleted).toEqual(["1", "2"])
  expect(batchedLookups).toEqual([4])
})


describe("saved review matching in chat", () => {
  const requested = "delete seven the machinist small things like these and tenet"
  const rows = [
    ["1", "Se7en", "1995", "2025-09-19", null],
    ["2", "The Machinist", "2004", "2025-11-03", null],
    ["3", "Small Things Like These", "2024", "2025-12-02", null],
  ]
  const keys = ["se7en", "themachinist", "smallthingslikethese"]
  const fields = ["id", "title", "year", "watched_on", "letterboxd_url"]
    .map((name) => ({ name, dataTypeID: name === "year" ? 23 : 25 }))

  async function chatTurns(turns: string[]) {
    const deleted: string[] = []
    server.use(http.post(databaseEndpoint, async ({ request }) => {
      const body = await request.json() as SqlQuery | { queries: SqlQuery[] }
      return respondToReviewQueries(body, ({ query, params }) => {
        if (query.includes("DELETE FROM reviews")) {
          deleted.push(params[0])
          return { fields: fields.slice(0, 1), rows: [[params[0]]] }
        }
        if (query.includes("SELECT DISTINCT title")) {
          return { fields: [fields[1]], rows: rows.map((row) => [row[1]]) }
        }
        return { fields, rows: rows.filter((_, index) => params[0].includes(`"${keys[index]}"`)) }
      })
    }))
    const session = await makeSessionCookie(env.ADMIN_SESSION_SECRET)
    const response = await chat({
      env: { ...env, DATABASE_URL: databaseUrl },
      request: new Request("https://example.com/api/chat", {
        method: "POST",
        headers: { Cookie: `pk_admin=${session}` },
        body: JSON.stringify({ messages: turns.map((text, index) => ({
          id: String(index), role: index % 2 === 0 ? "user" : "assistant", parts: [{ type: "text", text }],
        })) }),
      }),
    } as Parameters<typeof chat>[0])
    const chunks = (await response.text()).split("\n")
      .flatMap((line) => line.startsWith("data: {") ? [JSON.parse(line.slice(6))] : [])
    const calls = chunks.filter((chunk) => chunk.type === "tool-input-available")
    const text = chunks.filter((chunk) => chunk.type === "text-delta").map((chunk) => chunk.delta).join("")
    return { calls, deleted, text }
  }

  it("keeps an unresolved phrase intact when coverage is incomplete or there are multiple valid splits", () => {
    expect(splitSavedReviewTitles("seven unknown title", ["Se7en"])).toBeNull()
    expect(splitSavedReviewTitles("a b c", ["A", "A B", "B C", "C"])).toBeNull()
  })

  it("recovers adjacent saved titles and leaves a missing title separate", async () => {
    const result = await chatTurns([requested])
    expect(result.calls.filter((call) => call.toolName === "deleteReview").map((call) => call.input.title))
      .toEqual(["Se7en", "The Machinist", "Small Things Like These", "tenet"])
    expect(result.deleted).toEqual(["1", "2", "3"])
    expect(result.text).toContain("No saved review matched tenet.")
  })

  it("matches the prior request against Neon without writing when asked to hold deletion", async () => {
    const result = await chatTurns([requested, "Some titles did not match.", "Come back to me matching the movies, don't delete yet"])
    expect(result.calls.map((call) => call.toolName)).toEqual(["listReviews"])
    expect(result.deleted).toEqual([])
    expect(result.text).toContain("Se7en (1995)")
    expect(result.text).toContain("The Machinist (2004)")
    expect(result.text).toContain("Small Things Like These (2024)")
    expect(result.text).toContain("No saved review matched tenet.")
  })

  it("checks the title named in a hold request instead of reusing earlier targets", async () => {
    const result = await chatTurns([requested, "Some titles did not match.", "Don't delete Seven yet."])
    expect(result.calls.map((call) => call.toolName)).toEqual(["listReviews"])
    expect(result.deleted).toEqual([])
    expect(result.text).toContain("Se7en (1995)")
    expect(result.text).not.toContain("The Machinist")
  })

  it("answers a title-and-year question using current saved rows", async () => {
    const result = await chatTurns(["what movie is seven from 2019"])
    expect(result.deleted).toEqual([])
    expect(result.text).toBe("No saved review matched seven (2019). Saved title matches: Se7en (1995).")
  })
})
