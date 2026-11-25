import { createWorkersAI } from "workers-ai-provider"
import {
  convertToModelMessages,
  createUIMessageStream,
  createUIMessageStreamResponse,
  isToolUIPart,
  stepCountIs,
  streamText,
  toUIMessageStream,
  tool,
  type UIMessage,
  type UIMessageStreamWriter,
} from "ai"
import { z } from "zod"
import { createReviewRepository, normalizeReviewTitle, type NewReview, type ReviewRepository } from "../../lib/db"
import { parseLetterboxdHtml } from "../../lib/letterboxd-html"
import { looksLikeHtml, normalizeLetterboxdUrl } from "../../lib/letterboxd"
import { splitSavedReviewTitles } from "../../lib/review-delete-matching"
import { searchMovie } from "../../lib/tmdb"
import { isAdmin } from "../_shared/auth"
import { json, methodNotAllowed } from "../_shared/http"
import type { AppPagesFunction } from "../types"

const MODEL = "@cf/zai-org/glm-4.7-flash" as const
const MAX_IMPORT_SIZE = 25
const MAX_DELETE_TARGETS = 12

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
type ReviewCandidates = Awaited<ReturnType<ReviewRepository["findReviewCandidates"]>>
type DeleteResult =
  | { ok: true; status: "deleted" }
  | { ok: false; status: "absent" | "target_required" | "already_attempted" | "limit_reached" }
  | { ok: false; status: "ambiguous"; matches: ReviewCandidates }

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
  return deleteFromMatches(repository, matches)
}

async function deleteFromMatches(repository: ReviewRepository, matches: ReviewCandidates): Promise<DeleteResult> {
  if (matches.length > 1) return { ok: false, status: "ambiguous", matches }
  const match = matches[0]
  return match && await repository.deleteReview(match.id) ? { ok: true, status: "deleted" } : { ok: false, status: "absent" }
}

function deleteRequest(text: string): string | undefined {
  const input = text.trim().match(/^(?:(?:please|can you|could you|would you) +)?delete +(?:(?:the +)?reviews?(?: +(?:for|of|with +id))? +)?([\s\S]+?)\.?$/i)
  return input?.[1].replace(/ +please[.!]?$/i, "").trim()
}

function parseDeleteTarget(value: string): DeleteTarget | null {
  if (z.string().uuid().safeParse(value).success) return { id: value }

  const titleAndDate = value.match(/^([\s\S]*?)(?: +\((\d{4})\))?(?: +watched(?: +on)? +(\d{4}-\d{2}-\d{2}))?$/i)
  const title = titleAndDate?.[1].replace(/^["“]|["”]$/g, "")
  if (!title || /^(?:this review|that review|the one|all reviews|both reviews|review)$/i.test(title)) return null
  const target = deleteTargetSchema.safeParse({
    title,
    year: titleAndDate?.[2] ? Number(titleAndDate[2]) : undefined,
    watched_on: titleAndDate?.[3],
  })
  return target.success ? target.data : null
}

function splitDeleteRequest(request: string, preferCommas = true): string[] {
  const pieces = request.split(/("[^"]*"|“[^”]*”)/)
  const hasComma = preferCommas && pieces.some((piece, index) => index % 2 === 0 && /[,;\n]/.test(piece))
  const divider = hasComma ? /[,;\n]+\s*(?:(?:and|&)\s+)?/i : /\s+(?:and|&)\s+/i
  const titles = [""]
  for (const [index, piece] of pieces.entries()) {
    const [first, ...rest] = index % 2 === 0 ? piece.split(divider) : [piece]
    titles[titles.length - 1] += first
    titles.push(...rest)
  }
  return titles.map((title) => title.trim()).filter(Boolean)
}

function asksToHoldDeletion(text: string): boolean {
  return /\b(?:don['’]t|do not|never)\s+(?:(?:actually|yet)\s+)?(?:delete|remove)\b|\b(?:before|without)\s+(?:deleting|removing)\b/i.test(text)
}

function heldDeleteRequest(text: string): string | undefined {
  const match = text.trim().match(/^(?:please +)?(?:don['’]t|do not|never) +(?:delete|remove) +(.+?)(?: +yet)?[.!]?$/i)
  const title = match?.[1].trim()
  return title && !/^(?:yet|them|those|anything)$/i.test(title) ? title : undefined
}

function savedTitleQuestion(text: string) {
  const match = text.trim().match(/^(?:what (?:movie|film|review) is|do i have|is there) +(.+?) +(?:from +|\()(\d{4})\)?[?.!]?$/i)
  return match ? { title: match[1], year: Number(match[2]) } : null
}

function userText(message: AdminChatMessage | undefined): string {
  if (message?.role !== "user" || !Array.isArray(message.parts)) return ""
  return message.parts.flatMap((part) => part.type === "text" ? [part.text] : []).join("")
}

function deleteClarificationTarget(messages: AdminChatMessage[], latestText: string): DeleteTarget | null {
  const reply = messages.at(-2)
  if (reply?.role !== "assistant" || !Array.isArray(reply.parts)) return null

  const selection = latestText.trim().replace(/[.!]$/, "")
  const selectedId = z.string().uuid().safeParse(selection).success ? selection.toLowerCase() : null
  const watchedOn = selection.match(/^(?:(?:the one (?:i )?watched(?: on)?|on) )?(\d{4}-\d{2}-\d{2})$/i)?.[1]
  const choices = reply.parts.flatMap((part) => {
    if (part.type === "data-review-delete" && part.data?.status === "ambiguous") return part.data.matches
    if (!isToolUIPart(part) || part.type !== "tool-deleteReview" || part.state !== "output-available") return []
    const result = part.output as DeleteResult
    return result?.status === "ambiguous" ? result.matches : []
  })
  const matching = choices.filter((choice) => selectedId ? choice.id === selectedId : choice.watched_on === watchedOn)
  return matching.length === 1 ? { id: matching[0].id } : null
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

function writeText(writer: UIMessageStreamWriter<AdminChatMessage>, text: string) {
  const id = crypto.randomUUID()
  writer.write({ type: "text-start", id })
  writer.write({ type: "text-delta", id, delta: text })
  writer.write({ type: "text-end", id })
}

async function runReviewTool<T>(
  writer: UIMessageStreamWriter<AdminChatMessage>,
  toolName: "listReviews" | "deleteReview",
  input: unknown,
  execute: () => Promise<T>,
) {
  const toolCallId = crypto.randomUUID()
  writer.write({ type: "tool-input-available", toolCallId, toolName, input })
  try {
    const output = await execute()
    writer.write({ type: "tool-output-available", toolCallId, output })
    return output
  } catch {
    writer.write({ type: "tool-output-error", toolCallId, errorText: "Could not complete this review operation." })
    return null
  }
}

async function runBatchDelete(
  writer: UIMessageStreamWriter<AdminChatMessage>,
  repository: ReviewRepository,
  titles: string[],
  readOnly = false,
) {
  // A comma-delimited list can still use "and" for its last two titles.
  const last = titles[titles.length - 1]
  const lastParts = splitDeleteRequest(last, false)
  if (titles.length > 1 && lastParts.length > 1) {
    const joined = parseDeleteTarget(last)
    if (!joined?.title || (await repository.findReviewCandidates(joined.title, joined.year, joined.watched_on)).length === 0) {
      titles = [...titles.slice(0, -1), ...lastParts]
    }
  }

  if (titles.length > MAX_DELETE_TARGETS) {
    writeText(writer, `You can delete up to ${MAX_DELETE_TARGETS} named reviews per message.`)
    return
  }

  const targets = [...new Map(titles.map((title) => {
    const target = parseDeleteTarget(title)
    return [JSON.stringify([target?.id ?? normalizeReviewTitle(target?.title ?? ""), target?.year, target?.watched_on]), {
      target,
      allowSplit: !/^["“]/.test(title),
    }]
  })).values()]
  if (targets.some(({ target }) => !target?.title)) {
    writeText(writer, "Use a film title for each review in a multi-review request. Separate titles with commas or 'and'.")
    return
  }

  const namedTargets = targets.flatMap(({ target, allowSplit }) =>
    target?.title ? [{ target: { ...target, title: target.title }, allowSplit }] : [],
  )
  const lookup = await runReviewTool(writer, "listReviews", { titles: namedTargets.map(({ target }) => target.title) }, async () => {
    const matches = await repository.findReviewCandidateGroups(namedTargets.map(({ target }) => target))
    const needsSplit = namedTargets.map(({ target, allowSplit }, index) =>
      !matches[index].length && allowSplit && target.year === undefined && !target.watched_on && /\s/.test(target.title),
    )
    const savedTitles = needsSplit.includes(true) ? await repository.listReviewTitles() : []
    const splits = namedTargets.map(({ target }, index) =>
      needsSplit[index] ? splitSavedReviewTitles(target.title, savedTitles) : null,
    )
    const recoveredTitles = [...new Set(splits.flatMap((split) => split ?? []))]
    const recoveredMatches = await repository.findReviewCandidateGroups(recoveredTitles.map((title) => ({ title })))
    const recovered = new Map(recoveredTitles.map((title, index) => [title, recoveredMatches[index]]))
    const groups = namedTargets.map(({ target }, index) =>
      splits[index]?.map((title) => ({
        target: { ...target, title },
        matches: recovered.get(title) ?? [],
      })) ?? [{ target, matches: matches[index] }],
    )
    return [...new Map(groups.flat().map((entry) => {
      const { title, year, watched_on } = entry.target
      return [JSON.stringify([normalizeReviewTitle(title), year, watched_on]), entry]
    })).values()]
  })
  if (!lookup) {
    writeText(writer, "I couldn't look up the saved reviews. Try again.")
    return
  }

  if (readOnly) {
    const replies = lookup.map(({ target, matches }) => matches.length
      ? matches.map(({ title, year, watched_on }) =>
        `• ${title}${year ? ` (${year})` : ""}, watched ${watched_on}`,
      ).join("\n")
      : `• No saved review matched ${target.title}.`)
    writeText(writer, `Matching saved reviews. No reviews deleted.\n\n${replies.join("\n")}`)
    return
  }
  if (lookup.length > MAX_DELETE_TARGETS) {
    writeText(writer, `You can delete up to ${MAX_DELETE_TARGETS} named reviews per message.`)
    return
  }

  const replies: string[] = []
  for (const { target, matches } of lookup) {
    const result = await runReviewTool(writer, "deleteReview", target, () => deleteFromMatches(repository, matches))
    replies.push(result ? deleteReply(result, target) : `Could not delete the review for ${target.title}.`)
  }
  writeText(writer, replies.join("\n\n"))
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

  const titleQuestion = savedTitleQuestion(latestText)
  if (titleQuestion) {
    return createUIMessageStreamResponse({
      stream: createUIMessageStream<AdminChatMessage>({
        onError: () => "Could not look up that saved review. Try again.",
        execute: async ({ writer }) => {
          const { title, year } = titleQuestion
          const rows = await runReviewTool(writer, "listReviews", { titles: [title] },
            () => reviewRepository.findReviewCandidates(title),
          )
          if (!rows) return
          const matches = rows.filter((row) => row.year === year)
          if (matches.length) {
            writeText(writer, matches.map((row) => `${row.title} (${row.year}), watched ${row.watched_on}.`).join("\n"))
            return
          }
          const otherTitles = [...new Set(rows.map((row) => row.year ? `${row.title} (${row.year})` : row.title))]
          const note = otherTitles.length ? ` Saved title matches: ${otherTitles.join(", ")}.` : ""
          writeText(writer, `No saved review matched ${title} (${year}).${note}`)
        },
      }),
    })
  }

  const readOnly = asksToHoldDeletion(latestText)
  const refersToPriorTitles = /^(?:(?:please|can you|could you|would you) +)?(?:delete|remove) +(?:those|them)(?: +reviews?)?[.!?]?$/i.test(latestText.trim()) ||
    /^no\b[\s\S]*\band (?:delete|remove) (?:those|them)[.!]?$/i.test(latestText.trim())
  if (readOnly || refersToPriorTitles) {
    const previousRequest = (readOnly ? heldDeleteRequest(latestText) : undefined) ??
      messages.slice(0, -1).reverse()
        .map((message) => deleteRequest(userText(message)))
        .find((request) => request !== undefined)
    return createUIMessageStreamResponse({
      stream: createUIMessageStream<AdminChatMessage>({
        onError: () => readOnly
          ? "Could not look up the saved reviews. No reviews were deleted."
          : "Could not finish the delete request. Check the tool results before trying again.",
        execute: ({ writer }) => previousRequest
          ? runBatchDelete(writer, reviewRepository, splitDeleteRequest(previousRequest), readOnly)
          : writeText(writer, "No reviews deleted. Which titles should I check?"),
      }),
    })
  }

  const request = deleteRequest(latestText)
  const titles = request ? splitDeleteRequest(request) : []
  const deleteTarget = (request ? parseDeleteTarget(request) : null) ?? deleteClarificationTarget(messages, latestText)
  if (deleteTarget || titles.length > 1) {
    return createUIMessageStreamResponse({
      stream: createUIMessageStream<AdminChatMessage>({
        onError: () => "Could not finish the delete request. Check the tool results before trying again.",
        execute: async ({ writer }) => {
          const exactMatches = titles.length > 1 && deleteTarget?.title
            ? await reviewRepository.findReviewCandidates(deleteTarget.title, deleteTarget.year, deleteTarget.watched_on)
            : undefined
          if (titles.length > 1 && !exactMatches?.length) {
            return runBatchDelete(writer, reviewRepository, titles)
          }
          if (deleteTarget) {
            const matches = exactMatches ?? (deleteTarget.title
              ? await reviewRepository.findReviewCandidates(deleteTarget.title, deleteTarget.year, deleteTarget.watched_on)
              : undefined)
            if (matches?.length === 0 && deleteTarget.title && !deleteTarget.year && !deleteTarget.watched_on &&
              /\s/.test(deleteTarget.title) && request && !/^["“]/.test(request)) {
              return runBatchDelete(writer, reviewRepository, [request])
            }
            const result = matches
              ? await deleteFromMatches(reviewRepository, matches)
              : await deleteSavedReview(reviewRepository, deleteTarget)
            writer.write({ type: "data-review-delete", data: result })
            writeText(writer, deleteReply(result, deleteTarget))
          }
        },
      }),
    })
  }

  const workersAI = createWorkersAI({ binding: context.env.AI })
  let importCalled = false
  const attemptedDeletes = new Set<string>()
  const ambiguousTitles = new Set<string>()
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

After an import, report created reviews, skipped duplicates, and failed TMDB matches.

For any question about saved reviews, look them up in the current request. Old messages and prior tool results can be stale. Only name saved titles, release years, or watch dates returned by the current lookup. A limited list is not the entire catalog. Do not infer other titles from actors, directors, or public film knowledge.

For an explicit delete request, identify every film title the user named. If there is more than one title, call listReviews once with the titles in its titles array, then call deleteReview separately for each title. Continue until you have handled every requested title, even when one is absent or ambiguous. Never combine multiple film titles into a single deleteReview input. Seven and Se7en are alternate spellings of the same title.
Use the film title as the selector. Include the release year or watch date only if the user specified it or selected it in response to a question. Use a review ID only when the latest user message explicitly includes it. If multiple reviews match a title, show their watch dates and review IDs and ask which one the user means. Never guess or ask for a separate confirmation phrase. Summarize the tool outcomes for each title only after the tool calls. Say a review was deleted only when the tool reports status "deleted".`,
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
    stopWhen: stepCountIs(MAX_DELETE_TARGETS + 3),
    activeTools: /^(?:(?:please|can you|could you|would you) +)?(?:delete|remove)\b/i.test(latestText.trim())
      ? undefined
      : ["importReviews", "listReviews"],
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
        description: "List saved reviews. Pass a titles array to look up every requested title separately, including older reviews.",
        inputSchema: z.object({
          limit: z.number().int().min(1).max(50).default(20),
          titles: z.array(z.string().trim().min(1)).min(1).max(MAX_DELETE_TARGETS).optional(),
        }),
        execute: async ({ limit, titles }) => {
          if (titles) {
            const matches = await reviewRepository.findReviewCandidateGroups(titles.map((title) => ({ title })))
            return titles.map((title, index) => ({ requestedTitle: title, matches: matches[index] }))
          }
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
          const suppliedId = id && latestText.toLowerCase().includes(id.toLowerCase()) ? id : undefined
          const titleKey = normalizeReviewTitle(selector.title ?? "")
          if (!suppliedId && !titleKey) return { ok: false, status: "target_required" }
          const key = suppliedId?.toLowerCase() ?? JSON.stringify([titleKey, selector.year, selector.watched_on])
          if (attemptedDeletes.has(key) || (!suppliedId && ambiguousTitles.has(titleKey))) {
            return { ok: false, status: "already_attempted" }
          }
          if (attemptedDeletes.size >= MAX_DELETE_TARGETS) return { ok: false, status: "limit_reached" }
          attemptedDeletes.add(key)
          const result = await deleteSavedReview(reviewRepository, { ...selector, id: suppliedId })
          if (result.status === "ambiguous") ambiguousTitles.add(titleKey)
          return result
        },
      }),
    },
  })

  return createUIMessageStreamResponse({
    stream: toUIMessageStream({ stream: result.stream }),
  })
}
