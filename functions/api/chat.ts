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
import { parseLetterboxdHtml } from "../../lib/letterboxd-html"
import { looksLikeHtml, normalizeLetterboxdUrl } from "../../lib/letterboxd"
import { searchMovie } from "../../lib/tmdb"
import { isAdmin } from "../_shared/auth"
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

const deleteTargetSchema = z.object({
  id: z.string().uuid().optional(),
  title: z.string().trim().regex(/[\p{L}\p{N}]/u).optional(),
  year: z.number().int().min(1878).max(2200).optional(),
  watched_on: isoDate.optional(),
})

type DeleteTarget = z.infer<typeof deleteTargetSchema>
type DeleteResult =
  | { ok: true; status: "deleted" }
  | { ok: false; status: "absent" | "target_required" | "already_attempted" }
  | { ok: false; status: "ambiguous"; matches: Awaited<ReturnType<ReviewRepository["findReviewCandidates"]>> }

export type AdminChatMessage = UIMessage<unknown, {
  "review-import": ImportResult
  "review-delete": DeleteResult
}>

async function deleteSavedReview(repository: ReviewRepository, target: DeleteTarget): Promise<DeleteResult> {
  if (target.id) {
    return await repository.deleteReview(target.id) ? { ok: true, status: "deleted" } : { ok: false, status: "absent" }
  }
  if (!target.title) return { ok: false, status: "target_required" }

  const matches = await repository.findReviewCandidates(target.title, target.year, target.watched_on)
  if (matches.length > 1) return { ok: false, status: "ambiguous", matches }
  const match = matches[0]
  return match && await repository.deleteReview(match.id) ? { ok: true, status: "deleted" } : { ok: false, status: "absent" }
}

function directDeleteTarget(text: string): DeleteTarget | null {
  const input = text.trim().match(/^(?:please +)?delete +(?:the +)?(?:review(?: +(?:for|of|with +id))? +)?(.+?)\.?$/i)
  if (!input) return null
  const value = input[1].replace(/ +please[.!]?$/i, "").trim()
  if (z.string().uuid().safeParse(value).success) return { id: value }

  const titleAndDate = value.match(/^(.*?)(?: +\((\d{4})\))?(?: +watched(?: +on)? +(\d{4}-\d{2}-\d{2}))?$/i)
  const title = titleAndDate?.[1].replace(/^["“]|["”]$/g, "")
  if (!title || /^(?:this review|that review|the one|all reviews|both reviews|review)$/i.test(title)) return null
  const target = deleteTargetSchema.safeParse({
    title,
    year: titleAndDate?.[2] ? Number(titleAndDate[2]) : undefined,
    watched_on: titleAndDate?.[3],
  })
  return target.success ? target.data : null
}

function userText(message: AdminChatMessage | undefined): string {
  if (message?.role !== "user" || !Array.isArray(message.parts)) return ""
  return message.parts.flatMap((part) => part.type === "text" ? [part.text] : []).join("")
}

function deleteClarificationTarget(messages: AdminChatMessage[], latestText: string): DeleteTarget | null {
  const previousReply = messages.at(-2)
  const askedWhich = previousReply?.role === "assistant" && Array.isArray(previousReply.parts) &&
    previousReply.parts.some((part) => part.type === "data-review-delete" && part.data?.status === "ambiguous")
  if (!askedWhich) return null
  const originalTarget = directDeleteTarget(userText(messages.at(-3)))
  if (!originalTarget?.title) return null

  const selection = latestText.trim().replace(/[.!]$/, "")
  if (z.string().uuid().safeParse(selection).success) return { id: selection }
  const watchedOn = selection.match(/^(?:(?:the one (?:i )?watched(?: on)?|on) )?(\d{4}-\d{2}-\d{2})$/i)?.[1]
  return watchedOn && isoDate.safeParse(watchedOn).success ? { ...originalTarget, watched_on: watchedOn } : null
}

function deleteReply(result: DeleteResult, target: DeleteTarget): string {
  if (result.status === "deleted") return target.title ? `Deleted the review for ${target.title}.` : "Deleted the review."
  if (result.status === "absent") return target.title
    ? `No saved review matched ${target.title}. It may already be absent.`
    : "That review was already absent."
  if (result.status !== "ambiguous") return "Which review would you like to delete?"

  const choices = result.matches.map(({ title, year, watched_on, id }) =>
    `• ${title}${year ? ` (${year})` : ""}, watched ${watched_on} · ${id}`,
  )
  return `Which review should I delete? Reply with the watch date or review ID.\n\n${choices.join("\n")}`
}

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
  const latestText = userText(messages.at(-1))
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

  const deleteTarget = directDeleteTarget(latestText) ?? deleteClarificationTarget(messages, latestText)
  if (deleteTarget) {
    return createUIMessageStreamResponse({
      stream: createUIMessageStream<AdminChatMessage>({
        onError: () => "Could not delete the review. Try again.",
        execute: async ({ writer }) => {
          const result = await deleteSavedReview(reviewRepository, deleteTarget)
          writer.write({ type: "data-review-delete", data: result })
          const id = crypto.randomUUID()
          writer.write({ type: "text-start", id })
          writer.write({ type: "text-delta", id, delta: deleteReply(result, deleteTarget) })
          writer.write({ type: "text-end", id })
        },
      }),
    })
  }

  const workersAI = createWorkersAI({ binding: context.env.AI })
  let importCalled = false
  let deleteAttempted = false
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

After an import, report created reviews, skipped duplicates, and failed TMDB matches. You may also list reviews.

For an explicit request to delete one saved review, call deleteReview immediately. If the admin names a film, use its title as the selector and include the release year or watch date only if the admin specified it or selected it in response to an ambiguity question. Use a review ID only when the latest user message explicitly includes it. If multiple reviews match, show their watch dates and, when useful, Letterboxd links or review IDs, and ask which one they mean. Once they choose, delete directly. Never ask for a separate confirmation phrase or ask for an ID when a title or watch date identifies the review. Report exactly what the tool returned. Say the review was deleted only when the tool reports status "deleted".`,
    messages: await convertToModelMessages(messages.map((message) => ({
      ...message,
      parts: message.parts.filter((part) => part.type !== "tool-requestDeleteReview").map((part) =>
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
      deleteReview: tool({
        description: "Delete one saved review when the admin explicitly requests it. Use the film title and any specified release year or watch date, or a review ID supplied in the latest user message. A title matching multiple rows returns choices without deleting.",
        inputSchema: deleteTargetSchema,
        execute: async ({ id, ...selector }): Promise<DeleteResult> => {
          if (deleteAttempted) return { ok: false, status: "already_attempted" }
          deleteAttempted = true
          const suppliedId = id && latestText.toLowerCase().includes(id.toLowerCase()) ? id : undefined
          return deleteSavedReview(reviewRepository, { ...selector, id: suppliedId })
        },
      }),
    },
  })

  return createUIMessageStreamResponse({
    stream: toUIMessageStream({ stream: result.stream }),
  })
}
