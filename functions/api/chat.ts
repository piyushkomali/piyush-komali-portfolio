import { createWorkersAI } from "workers-ai-provider"
import {
  convertToModelMessages,
  createUIMessageStream,
  createUIMessageStreamResponse,
  stepCountIs,
  streamText,
  toUIMessageStream,
  tool,
  type UIMessage,
} from "ai"
import { z } from "zod"
import { createReviewRepository, type NewReview, type ReviewRepository } from "../../lib/db"
import { createDeleteConfirmation, isConfirmedDeleteMessage } from "../../lib/delete-confirmation"
import { parseLetterboxdHtml } from "../../lib/letterboxd-html"
import { looksLikeHtml, normalizeLetterboxdUrl } from "../../lib/letterboxd"
import { searchMovie } from "../../lib/tmdb"
import { isAdmin, sessionSecret } from "../_shared/auth"
import { json, methodNotAllowed } from "../_shared/http"
import type { AppPagesFunction } from "../types"

const MODEL = "@cf/zai-org/glm-4.7-flash" as const
const MAX_IMPORT_SIZE = 25

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((value) => {
  const date = new Date(`${value}T00:00:00Z`)
  return !Number.isNaN(date.valueOf()) && date.toISOString().slice(0, 10) === value
}, "Must be a real ISO date")

const parsedReviewSchema = z.object({
  title: z.string().trim().min(1),
  year: z.number().int().min(1878).max(2200).nullish(),
  rating: z.number().min(0).max(5),
  liked: z.boolean().default(false),
  rewatch: z.boolean().default(false),
  review: z.string().nullish(),
  watched_on: isoDate,
  tags: z.array(z.string().trim().min(1).max(50)).max(30).default([]),
  letterboxd_url: z.string().refine((url) => {
    try {
      return normalizeLetterboxdUrl(url) !== null
    } catch {
      return false
    }
  }, "A valid Letterboxd review URL is required"),
})

export const importReviewsSchema = z.object({
  reviews: z.array(parsedReviewSchema).min(1).max(MAX_IMPORT_SIZE),
})

type ParsedReview = z.infer<typeof parsedReviewSchema>
type ImportEntry = { title: string; letterboxd_url: string }
export type ImportResult =
  | { error: string }
  | { created: ImportEntry[]; duplicates: ImportEntry[]; failed: ImportEntry[] }

export type AdminChatMessage = UIMessage<unknown, { "review-import": ImportResult }>

function todayInNewYork(): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date())
  const value = Object.fromEntries(parts.map((part) => [part.type, part.value]))
  return `${value.year}-${value.month}-${value.day}`
}

async function mapWithConcurrency<T, R>(
  values: T[],
  concurrency: number,
  mapper: (value: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = []
  let nextIndex = 0
  async function worker(): Promise<void> {
    while (nextIndex < values.length) {
      const index = nextIndex++
      results[index] = await mapper(values[index], index)
    }
  }

  const workerCount = Math.min(concurrency, values.length)
  // workerCount = 5 → [Promise, Promise, Promise, Promise, Promise]
  const workerPromises = Array.from({ length: workerCount }, () => worker())
  await Promise.all(workerPromises)

  return results
}

async function importReviews(
  tmdbKey: string | undefined,
  reviewRepository: ReviewRepository,
  reviews: ParsedReview[],
): Promise<ImportResult> {
  const seen = new Set<string>()
  const unique = []
  const duplicates: ImportEntry[] = []

  for (const review of reviews) {
    let url
    try {
      url = normalizeLetterboxdUrl(review.letterboxd_url)
    } catch {
      // Report the same per-review message for missing and malformed links.
    }
    if (!url) {
      return { error: `${review.title} needs a valid Letterboxd review URL before this batch can be imported.` }
    }
    if (seen.has(url)) {
      duplicates.push({ title: review.title, letterboxd_url: url })
      continue
    }

    seen.add(url)
    unique.push({
      ...review,
      review: review.review?.trim() || null,
      tags: [...new Set(review.tags.map((tag) => tag.trim().toLowerCase()))],
      letterboxd_url: url,
    })
  }

  const enriched = await mapWithConcurrency(unique, 5, async (review) => {
    const hit = await searchMovie(tmdbKey, review.title, review.year)
    if (!hit) return { failed: review }

    return {
      matched: {
        ...review,
        poster_url: hit.poster_url,
        tmdb_id: hit.id,
      } satisfies NewReview,
    }
  })
  const matched = enriched.flatMap((result) => result.matched ? [result.matched] : [])
  const toEntry = ({ title, letterboxd_url }: ImportEntry): ImportEntry => ({ title, letterboxd_url })
  const failed = enriched.flatMap((result) => result.failed ? [toEntry(result.failed)] : [])

  if (!matched.length) return { created: [], duplicates, failed }

  const result = await reviewRepository.createReviews(matched)
  const databaseDuplicates = new Set(result.duplicateIndexes)
  return {
    created: matched.filter((_, index) => !databaseDuplicates.has(index)).map(toEntry),
    duplicates: [...duplicates, ...result.duplicateIndexes.map((index) => toEntry(matched[index]))],
    failed,
  }
}

export const onRequest: AppPagesFunction = async (context) => {
  if (!(await isAdmin(context.request, context.env))) {
    return json({ error: { code: "unauthorized", message: "Unauthorized" } }, { status: 401 })
  }
  if (context.request.method !== "POST") return methodNotAllowed(["POST"])

  let body: { messages?: AdminChatMessage[] }
  try {
    body = await context.request.json()
  } catch {
    return json({ error: { code: "invalid_body", message: "Invalid request body type" } }, { status: 400 })
  }
  if (!Array.isArray(body.messages)) {
    return json({ error: { code: "invalid_messages", message: "messages must be an array" } }, { status: 400 })
  }
  const messages = body.messages
  const reviewRepository = createReviewRepository(context.env.DATABASE_URL)

  const today = todayInNewYork()
  const latest = messages.at(-1)
  const latestText = latest?.role === "user" && Array.isArray(latest.parts)
    ? latest.parts.flatMap((part) => part.type === "text" ? [part.text] : []).join("")
    : ""
  const html = parseLetterboxdHtml(latestText, today)
  if (html) {
    return createUIMessageStreamResponse({
      stream: createUIMessageStream<AdminChatMessage>({
        onError: () => "The import failed. Retry to try this paste again.",
        execute: async ({ writer }) => {
          const batch = importReviewsSchema.safeParse(html)
          let result: ImportResult
          if (html.error) {
            result = { error: html.error }
          } else if (!batch.success) {
            result = {
              error: html.reviews && html.reviews.length > MAX_IMPORT_SIZE
                ? `Paste up to ${MAX_IMPORT_SIZE} reviews at a time.`
                : "Some review details are invalid. Check the dates, ratings, and tags before trying again.",
            }
          } else {
            result = await importReviews(context.env.TMDB_API_KEY, reviewRepository, batch.data.reviews)
          }
          writer.write({ type: "data-review-import", data: result })
        },
      }),
    })
  }

  const workersAI = createWorkersAI({ binding: context.env.AI })
  let importCalled = false
  const result = streamText({
    model: workersAI(MODEL, { reasoning_effort: "low" }),
    system: `You are the CMS assistant for Piyush Komali's film review database.
Today's date in America/New_York is ${today}.

For an import, extract every review into one array and call importReviews exactly once. Never split a single user message across multiple importReviews calls. If there are more than ${MAX_IMPORT_SIZE} reviews, do not call tools; ask the user to split the paste. If any review is ambiguous or missing a required title, ask one brief clarifying question before calling tools.

FIELD RULES
- rating is 0..5. If absent, use 0.
- watched_on is YYYY-MM-DD. If only month/day is present, use ${today.slice(0, 4)}. If absent, use ${today}.
- liked is true only for an explicit heart/like indication.
- rewatch is true only when explicitly marked as a rewatch.
- tags are short lowercase strings.
- preserve the user's review prose and voice exactly; use an empty string when absent.
- every review requires its own explicitly supplied Letterboxd review permalink, including any numbered rewatch suffix. If any URL is missing or unclear, ask for it before calling importReviews. A generic film URL is not a review permalink.
- never invent details.

After a tool result, clearly report created reviews, skipped duplicates, and failed TMDB matches. You may also list reviews. To delete, first call requestDeleteReview with the review id and show the returned confirmation phrase exactly. Ask the user to send that phrase as their entire next message. Only then call deleteReview for the same id. Never call both deletion tools in one turn.`,
    messages: await convertToModelMessages(messages.map((message) => ({
      ...message,
      parts: message.parts.map((part) =>
        part.type === "text" && message.role === "user" && looksLikeHtml(part.text)
          ? { ...part, text: "[Letterboxd HTML paste]" }
          : part,
      ),
    })), {
      ignoreIncompleteToolCalls: true,
      convertDataPart: (part) => part.type === "data-review-import"
        ? { type: "text", text: JSON.stringify(part.data) }
        : undefined,
    }),
    stopWhen: stepCountIs(5),
    tools: {
      importReviews: tool({
        description: `Validate and atomically import one complete batch of 1 to ${MAX_IMPORT_SIZE} reviews. Call exactly once per user paste.`,
        inputSchema: importReviewsSchema,
        execute: async ({ reviews }) => {
          if (importCalled) {
            return { error: "Only one importReviews call is allowed per user message" }
          }
          importCalled = true
          return importReviews(context.env.TMDB_API_KEY, reviewRepository, reviews)
        },
      }),
      listReviews: tool({
        description: "List existing reviews, most recent first.",
        inputSchema: z.object({ limit: z.number().int().min(1).max(50).default(20) }),
        execute: async ({ limit }) => {
          const rows = await reviewRepository.listReviews(limit)
          return rows.map(({ id, title, year, rating, watched_on }) => ({
            id, title, year, rating, watched_on,
          }))
        },
      }),
      requestDeleteReview: tool({
        description: "Prepare a short-lived confirmation phrase for deleting a review. Show the full phrase to the user and wait for their next message.",
        inputSchema: z.object({ id: z.string().uuid() }),
        execute: async ({ id }) => ({
          confirmationPhrase: await createDeleteConfirmation(id, sessionSecret(context.env)),
          instruction: "Ask the user to send this exact phrase as their entire next message.",
        }),
      }),
      deleteReview: tool({
        description: "Delete a review by id only after the user's latest message exactly matches the signed confirmation phrase from requestDeleteReview.",
        inputSchema: z.object({ id: z.string().uuid() }),
        execute: async ({ id }) => {
          // Client-supplied assistant history cannot authorize deletion.
          if (!(await isConfirmedDeleteMessage(messages, id, sessionSecret(context.env)))) {
            return { ok: false, error: "Confirmation required. Call requestDeleteReview and wait for the user's exact reply." }
          }
          return { ok: await reviewRepository.deleteReview(id) }
        },
      }),
    },
  })

  return createUIMessageStreamResponse({
    stream: toUIMessageStream({ stream: result.stream }),
  })
}
