import { neon, type NeonQueryFunction } from "@neondatabase/serverless"

export type Sql = NeonQueryFunction<false, false>

const clients = new Map<string, Sql>()

/** Return one Neon HTTP client per connection string for this isolate. */
export function getSql(databaseUrl: string): Sql {
  if (!databaseUrl) throw new Error("DATABASE_URL is not configured")
  const existing = clients.get(databaseUrl)
  if (existing) return existing
  const client = neon(databaseUrl)
  clients.set(databaseUrl, client)
  return client
}

export type Review = {
  id: string
  title: string
  year: number | null
  poster_url: string | null
  rating: number
  liked: boolean
  rewatch: boolean
  review: string | null
  watched_on: string
  tags: string[]
  letterboxd_url: string | null
  tmdb_id: number | null
  created_at: string
}

type DatabaseReview = Omit<Review, "rating"> & { rating: number | string }

function normalizeReview(row: DatabaseReview): Review {
  return { ...row, rating: Number(row.rating) }
}

async function listReviews(sql: Sql, limit = 100): Promise<Review[]> {
  const rows = (await sql`
    SELECT id, title, year, poster_url, rating, liked, rewatch, review,
           to_char(watched_on, 'YYYY-MM-DD') AS watched_on,
           tags, letterboxd_url, tmdb_id, created_at
    FROM reviews
    ORDER BY watched_on DESC, created_at DESC
    LIMIT ${limit}
  `) as unknown as DatabaseReview[]
  return rows.map(normalizeReview)
}

export type NewReview = {
  title: string
  year?: number | null
  poster_url?: string | null
  rating: number
  liked?: boolean
  rewatch?: boolean
  review?: string | null
  watched_on: string
  tags?: string[]
  letterboxd_url?: string | null
  tmdb_id?: number | null
}

export type BatchInsertResult = {
  created: Review[]
  duplicateIndexes: number[]
}

type ReviewCandidate = Pick<Review, "id" | "title" | "year" | "watched_on" | "letterboxd_url">
type ReviewCandidateSelector = { title: string; year?: number; watched_on?: string }

export function normalizeReviewTitle(title: string): string {
  const normalized = title.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "")
  return normalized === "seven" ? "se7en" : normalized
}

function reviewCandidateQuery(sql: Sql, { title, year, watched_on }: ReviewCandidateSelector) {
  const key = normalizeReviewTitle(title)
  const titleKeys = key === "se7en" ? ["seven", "se7en"] : [key]
  return sql`
    SELECT id, title, year, to_char(watched_on, 'YYYY-MM-DD') AS watched_on, letterboxd_url
    FROM reviews
    WHERE regexp_replace(lower(title), '[^[:alnum:]]', '', 'g') = ANY(${titleKeys}::text[])
      AND (${year ?? null}::int IS NULL OR year = ${year ?? null})
      AND (${watched_on ?? null}::date IS NULL OR watched_on = ${watched_on ?? null})
    ORDER BY watched_on DESC, created_at DESC, id
    LIMIT 10
  `
}

export interface ReviewRepository {
  listReviews(limit?: number): Promise<Review[]>
  findReviewCandidates(title: string, year?: number, watchedOn?: string): Promise<ReviewCandidate[]>
  findReviewCandidateGroups(selectors: ReviewCandidateSelector[]): Promise<ReviewCandidate[][]>
  listReviewTitles(): Promise<string[]>
  createReviews(reviews: NewReview[]): Promise<BatchInsertResult>
  deleteReview(id: string): Promise<boolean>
}

/** Insert a validated review batch atomically, skipping exact URL conflicts. */
async function createBatchReviews(sql: Sql, reviews: NewReview[]): Promise<BatchInsertResult> {
  if (reviews.length === 0) return { created: [], duplicateIndexes: [] }
  const queries = reviews.map((review) => sql`
    INSERT INTO reviews
      (title, year, poster_url, rating, liked, rewatch, review, watched_on, tags, letterboxd_url, tmdb_id)
    VALUES
      (${review.title}, ${review.year ?? null}, ${review.poster_url ?? null}, ${review.rating},
       ${review.liked ?? false}, ${review.rewatch ?? false}, ${review.review ?? null},
       ${review.watched_on}, ${review.tags ?? []}, ${review.letterboxd_url ?? null},
       ${review.tmdb_id ?? null})
    ON CONFLICT (letterboxd_url) WHERE letterboxd_url IS NOT NULL DO NOTHING
    RETURNING id, title, year, poster_url, rating, liked, rewatch, review,
              to_char(watched_on, 'YYYY-MM-DD') AS watched_on,
              tags, letterboxd_url, tmdb_id, created_at
  `)
  const resultSets = (await sql.transaction(queries)) as unknown as DatabaseReview[][]
  const created: Review[] = []
  const duplicateIndexes: number[] = []
  resultSets.forEach((rows, index) => {
    if (rows[0]) created.push(normalizeReview(rows[0]))
    else duplicateIndexes.push(index)
  })
  return { created, duplicateIndexes }
}

async function deleteReview(sql: Sql, id: string): Promise<boolean> {
  const rows = (await sql`
    DELETE FROM reviews WHERE id = ${id} RETURNING id
  `) as unknown as { id: string }[]
  return rows.length > 0
}

export function createReviewRepository(databaseUrl: string): ReviewRepository {
  let sql: Sql | undefined
  function requestSql(): Sql {
    if (!sql) sql = getSql(databaseUrl)
    return sql
  }

  return {
    listReviews(limit = 100): Promise<Review[]> {
      return listReviews(requestSql(), limit)
    },

    async listReviewTitles(): Promise<string[]> {
      const sql = requestSql()
      const rows = await sql`SELECT DISTINCT title FROM reviews`
      return rows.map(({ title }) => String(title))
    },

    createReviews(reviews: NewReview[]): Promise<BatchInsertResult> {
      if (reviews.length === 0) return Promise.resolve({ created: [], duplicateIndexes: [] })
      return createBatchReviews(requestSql(), reviews)
    },

    async findReviewCandidates(title: string, year?: number, watchedOn?: string): Promise<ReviewCandidate[]> {
      return (await reviewCandidateQuery(requestSql(), { title, year, watched_on: watchedOn })) as ReviewCandidate[]
    },

    async findReviewCandidateGroups(selectors: ReviewCandidateSelector[]): Promise<ReviewCandidate[][]> {
      if (!selectors.length) return []
      const sql = requestSql()
      return (await sql.transaction(
        selectors.map((selector) => reviewCandidateQuery(sql, selector)),
        { isolationLevel: "RepeatableRead", readOnly: true },
      )) as ReviewCandidate[][]
    },
    deleteReview(id: string): Promise<boolean> {
      return deleteReview(requestSql(), id)
    },
  }
}
