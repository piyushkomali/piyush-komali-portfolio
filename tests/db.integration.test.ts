import { randomUUID } from "node:crypto"
import { afterAll, describe, expect, it } from "vitest"
import { createReviewRepository, getSql } from "@/lib/db"

const databaseUrl = process.env.TEST_DATABASE_URL
const integration = databaseUrl ? describe : describe.skip
const createdIds: string[] = []
const reviewRepository = databaseUrl ? createReviewRepository(databaseUrl) : null

integration("Neon review writes", () => {
  afterAll(async () => {
    if (!databaseUrl) return
    await Promise.all(createdIds.map((id) => reviewRepository!.deleteReview(id)))
  })

  it("skips an exact URL but keeps numbered reviews distinct", async () => {
    const token = randomUUID()
    const base = `https://letterboxd.com/test/film/${token}/`
    const common = { title: token, rating: 4, watched_on: "2026-08-29" }
    const first = await reviewRepository!.createReviews([
      { ...common, letterboxd_url: base },
      { ...common, letterboxd_url: `${base}1/` },
      { ...common, letterboxd_url: `${base}2/` },
    ])
    createdIds.push(...first.created.map((review) => review.id))
    expect(first.created).toHaveLength(3)

    const duplicate = await reviewRepository!.createReviews([{ ...common, letterboxd_url: base }])
    expect(duplicate.created).toHaveLength(0)
    expect(duplicate.duplicateIndexes).toEqual([0])
  })

  it("finds all same-title reviews and can select one by watch date", async () => {
    const token = randomUUID()
    const title = `Test Film: ${token}`
    const firstDate = "2026-08-29"
    const secondDate = "2026-09-01"
    const { created } = await reviewRepository!.createReviews([
      { title, rating: 4, year: 2026, watched_on: firstDate },
      { title, rating: 3, year: 2026, watched_on: secondDate },
    ])
    createdIds.push(...created.map((review) => review.id))
    const titleWithoutPunctuation = `Test Film ${token}`
    const candidates = await reviewRepository!.findReviewCandidates(titleWithoutPunctuation)
    expect(candidates.map((review) => review.id)).toEqual([created[1].id, created[0].id])
    const selected = await reviewRepository!.findReviewCandidates(titleWithoutPunctuation, 2026, firstDate)
    expect(selected.map((review) => review.id)).toEqual([created[0].id])
  })

  it("allows multiple rows without Letterboxd URLs", async () => {
    const rows = await reviewRepository!.createReviews([
      { title: randomUUID(), rating: 3, watched_on: "2026-08-29" },
      { title: randomUUID(), rating: 3, watched_on: "2026-08-29" },
    ])
    createdIds.push(...rows.created.map((review) => review.id))
    expect(rows.created).toHaveLength(2)
  })

  it("rolls back the batch on an unexpected constraint failure", async () => {
    const token = randomUUID()
    const url = `https://letterboxd.com/test/film/${token}/`
    await expect(
      reviewRepository!.createReviews([
        { title: token, rating: 4, watched_on: "2026-08-29", letterboxd_url: url },
        { title: "invalid", rating: 9, watched_on: "2026-08-29" },
      ]),
    ).rejects.toThrow()
    const sql = getSql(databaseUrl!)
    const rows = await sql`SELECT id FROM reviews WHERE letterboxd_url = ${url}`
    expect(rows).toHaveLength(0)
  })
})
