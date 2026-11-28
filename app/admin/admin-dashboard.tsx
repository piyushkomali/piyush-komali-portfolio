"use client"

import { useEffect, useState, useCallback, useRef } from "react"
import { useChat } from "@ai-sdk/react"
import { DefaultChatTransport, getToolName, isToolUIPart } from "ai"
import { looksLikeHtml } from "@/lib/letterboxd"
import type { AdminChatMessage, ImportResult } from "@/functions/api/chat"

type ReviewRow = {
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

function messageText(m: AdminChatMessage): string {
  // Concatenate all text parts. Tool call / tool result parts are rendered separately.
  return m.parts
    .filter((p): p is Extract<typeof p, { type: "text" }> => p.type === "text")
    .map((p) => p.text)
    .join("")
}

function ImportSummary({ result }: { result: ImportResult }) {
  if ("error" in result) {
    return <p role="alert" className="mt-2 rounded-md bg-red-950/50 p-3 text-sm text-red-200">{result.error}</p>
  }

  const groups = [
    { label: "Imported", entries: result.created },
    { label: "Skipped as duplicate", entries: result.duplicates },
    { label: "No TMDb match", entries: result.failed },
  ]

  return (
    <div className="mt-2 space-y-2 rounded-lg border border-white/10 bg-white/5 p-3">
      <output className="block text-sm font-medium">
        {result.created.length} imported · {result.duplicates.length} skipped · {result.failed.length} failed
      </output>
      {groups.filter(({ entries }) => entries.length > 0).map(({ label, entries }) => (
        <details key={label} open={label === "No TMDb match"}>
          <summary className="cursor-pointer text-xs text-white/75">{label} ({entries.length})</summary>
          <ul className="mt-1 max-h-40 space-y-1 overflow-auto pl-4">
            {entries.map(({ title, letterboxd_url }, index) => (
              <li key={`${letterboxd_url}:${index}`} className="text-xs">
                <a href={letterboxd_url} target="_blank" rel="noreferrer" className="break-words underline decoration-white/30">
                  {title} <span className="text-white/60">{new URL(letterboxd_url).pathname}</span>
                </a>
              </li>
            ))}
          </ul>
        </details>
      ))}
      {result.failed.length > 0 && (
        <p className="text-xs text-white/65">Check the film title and year, then paste the failed reviews again.</p>
      )}
    </div>
  )
}

function ToolActivity({ part }: { part: Parameters<typeof getToolName>[0] }) {
  const name = getToolName(part)
  const input = part.input as { title?: string; titles?: string[] } | undefined
  const target = typeof input?.title === "string" ? input.title :
    Array.isArray(input?.titles) ? input.titles.join(", ") : undefined
  const result = part.output as { status?: string } | undefined
  let status = "Running"
  if (part.state === "output-available") {
    status = result?.status === "deleted" ? "Deleted" :
      result?.status === "absent" ? "No match" :
      result?.status === "ambiguous" ? "Needs a choice" :
      result?.status === "target_required" || result?.status === "already_attempted" || result?.status === "limit_reached"
        ? "Skipped" : "Finished"
  } else if (part.state === "output-error" || part.state === "output-denied") {
    status = "Failed"
  }

  return (
    <details className="mt-2 rounded-md border border-white/10 bg-white/5 px-2 py-1 text-xs">
      <summary className="cursor-pointer break-words text-white/75">
        <code>{name}</code>{target ? ` · ${target}` : ""} · {status}
      </summary>
      {part.input !== undefined && (
        <pre className="mt-2 max-h-36 overflow-auto whitespace-pre-wrap break-all text-white/65">{JSON.stringify(part.input, null, 2)}</pre>
      )}
      {part.state === "output-available" && (
        <pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap break-all text-white/65">{JSON.stringify(part.output, null, 2)}</pre>
      )}
      {part.state === "output-error" && <p role="alert" className="mt-1 text-red-300">{part.errorText}</p>}
    </details>
  )
}

function latestSuccessfulReviewMutationKey(messages: AdminChatMessage[]): string | null {
  for (let messageIndex = messages.length - 1; messageIndex >= 0; messageIndex--) {
    const message = messages[messageIndex]

    for (let partIndex = message.parts.length - 1; partIndex >= 0; partIndex--) {
      const part = message.parts[partIndex]
      if (part.type === "data-review-import" && !("error" in part.data) && part.data.created.length > 0) {
        return `${message.id}:${partIndex}`
      }
      if (part.type === "data-review-delete" && part.data.ok) return `${message.id}:${partIndex}`
      if (!isToolUIPart(part) || part.state !== "output-available") continue
      if (part.type === "tool-deleteReview" && (part.output as { ok?: boolean })?.ok) {
        return part.toolCallId
      }
      if (part.type === "tool-importReviews") {
        const result = part.output as ImportResult
        if (result && !("error" in result) && result.created.length > 0) return part.toolCallId
      }
    }
  }

  return null
}

export function AdminDashboard() {
  const { messages, sendMessage, status, error, regenerate, setMessages, clearError } = useChat<AdminChatMessage>({
    transport: new DefaultChatTransport({ api: "/api/chat" }),
  })
  const busy = status === "submitted" || status === "streaming"
  const transcript = useRef<HTMLDivElement>(null)
  const followChat = useRef(true)
  const [mobilePanel, setMobilePanel] = useState<"chat" | "reviews">("chat")

  useEffect(() => {
    const scroll = transcript.current
    if (scroll && followChat.current) scroll.scrollTop = scroll.scrollHeight
  }, [messages, status, mobilePanel])

  const [input, setInput] = useState("")
  const [reviews, setReviews] = useState<ReviewRow[]>([])
  const [reviewsLoading, setReviewsLoading] = useState(true)
  const [reviewsError, setReviewsError] = useState<string | null>(null)
  const [deletingId, setDeletingId] = useState<string | null>(null)
  const [deleteMessage, setDeleteMessage] = useState("")
  const latestRequestId = useRef(0)
  const lastRefreshedMutation = useRef<string | null>(null)
  const reviewMutationKey = latestSuccessfulReviewMutationKey(messages)

  const loadReviews = useCallback(async () => {
    const requestId = ++latestRequestId.current
    setReviewsLoading(true)
    setReviewsError(null)
    try {
      const res = await fetch("/api/admin/reviews", { cache: "no-store" })
      if (requestId !== latestRequestId.current) return
      if (!res.ok) {
        setReviewsError(`Failed to load (${res.status})`)
        setReviews([])
      } else {
        const data = (await res.json()) as { reviews: ReviewRow[] }
        if (requestId !== latestRequestId.current) return
        setReviews(data.reviews || [])
      }
    } catch (e) {
      if (requestId !== latestRequestId.current) return
      setReviewsError(e instanceof Error ? e.message : "Failed to load")
    } finally {
      if (requestId === latestRequestId.current) setReviewsLoading(false)
    }
  }, [])

  useEffect(() => {
    const requestCounter = latestRequestId
    // oxlint-disable-next-line react/set-state-in-effect -- Start the initial fetch with its loading and error state.
    loadReviews()
    return () => {
      requestCounter.current++
    }
  }, [loadReviews])

  useEffect(() => {
    if (busy || !reviewMutationKey || lastRefreshedMutation.current === reviewMutationKey) return
    lastRefreshedMutation.current = reviewMutationKey
    // oxlint-disable-next-line react/set-state-in-effect -- Refresh once after all chat mutations finish.
    loadReviews()
  }, [busy, reviewMutationKey, loadReviews])

  async function onSend(e: React.FormEvent) {
    e.preventDefault()
    if (!input.trim() || busy) return
    followChat.current = true
    const text = input
    setInput("")
    await sendMessage({ text })
  }

  async function onDelete({ id, title }: ReviewRow) {
    if (deletingId) return
    setDeletingId(id)
    setDeleteMessage("")
    try {
      const res = await fetch(`/api/admin/reviews?id=${encodeURIComponent(id)}`, { method: "DELETE" })
      if (!res.ok) throw new Error("Delete request failed")
      const { ok } = await res.json() as { ok: boolean }
      setDeleteMessage(ok ? `Deleted the review for ${title}.` : `The review for ${title} was already absent.`)
      await loadReviews()
    } catch {
      setDeleteMessage(`Could not delete the review for ${title}. Try again.`)
    } finally {
      setDeletingId(null)
    }
  }

  async function onLogout() {
    const response = await fetch("/api/admin/login", { method: "DELETE" })
    if (response.ok) window.location.replace("/admin/login")
  }

  return (
    <main className="flex h-dvh min-h-0 flex-col overflow-hidden bg-black text-white">
      <header className="flex shrink-0 items-center justify-between gap-4 border-b border-white/10 px-4 py-3">
        <div>
          <h1 className="text-sm font-semibold tracking-tight">Reviews CMS</h1>
          <p className="text-[11px] text-white/50">
            Import Letterboxd reviews and manage your saved list.
          </p>
        </div>
        <button
          onClick={onLogout}
          className="text-xs text-white/60 hover:text-white/90 border border-white/15 rounded-md px-2 py-1"
        >
          Log out
        </button>
      </header>

      <nav aria-label="Reviews CMS panels" className="flex shrink-0 gap-4 border-b border-white/10 px-4 py-2 lg:hidden">
        <button type="button" aria-pressed={mobilePanel === "chat"} onClick={() => setMobilePanel("chat")}
          className="text-sm text-white/60 aria-pressed:font-semibold aria-pressed:text-white">
          Import chat
        </button>
        <button type="button" aria-pressed={mobilePanel === "reviews"} onClick={() => setMobilePanel("reviews")}
          className="text-sm text-white/60 aria-pressed:font-semibold aria-pressed:text-white">
          Saved reviews
        </button>
      </nav>

      <div className="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-2">
        <section aria-label="Import chat" className={`${mobilePanel === "chat" ? "flex" : "hidden"} min-h-0 min-w-0 flex-col border-white/10 lg:flex lg:border-r`}>
          <div
            ref={transcript}
            aria-label="Chat history"
            className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain p-4"
            onScroll={(e) => {
              const { scrollHeight, clientHeight, scrollTop } = e.currentTarget
              followChat.current = scrollHeight - clientHeight - scrollTop < 48
            }}
          >
            {messages.length === 0 && (
              <p className="text-sm text-white/65">
                Paste the HTML for one or more Letterboxd reviews. Include the link for each review.
              </p>
            )}

            {messages.map((message) => {
              const text = messageText(message)
              const isLargePaste = message.role === "user" && text.length > 500
              return (
                <article key={message.id} className={message.role === "user" ? "rounded-lg bg-white/5 p-3 text-sm" : "text-sm"}>
                  <div className="mb-1 text-[11px] font-medium text-white/60">
                    {message.role === "user" ? "You" : "Assistant"}
                  </div>
                  {isLargePaste ? (
                    <details>
                      <summary className="cursor-pointer font-medium">
                        {looksLikeHtml(text) ? "Pasted HTML" : "Long message"} · {text.length.toLocaleString()} characters
                      </summary>
                      <pre className="mt-2 max-h-44 overflow-auto whitespace-pre-wrap break-all rounded bg-black/40 p-2 text-xs">{text}</pre>
                    </details>
                  ) : text && (
                    <div className="whitespace-pre-wrap break-words leading-relaxed">{text}</div>
                  )}
                  {message.parts.map((part, index) => {
                    if (part.type === "data-review-import") return <ImportSummary key={index} result={part.data} />
                    if (!isToolUIPart(part)) return null
                    return (
                      <div key={part.toolCallId}>
                        <ToolActivity part={part} />
                        {getToolName(part) === "importReviews" && part.state === "output-available" && (
                          <ImportSummary result={part.output as ImportResult} />
                        )}
                      </div>
                    )
                  })}
                </article>
              )
            })}

            {busy && (
              <output className="block text-xs text-white/65">
                {status === "submitted" ? "Sending…" : "Processing…"}
              </output>
            )}
            {error && (
              <div role="alert" className="rounded border border-red-500/30 p-3 text-xs text-red-300">
                {error.message}{" "}
                <button type="button" onClick={() => regenerate()} className="font-medium underline">Retry</button>
              </div>
            )}
          </div>

          <form
            onSubmit={onSend}
            className="flex shrink-0 items-end gap-2 border-t border-white/10 p-3"
          >
            <textarea
              value={input}
              onChange={(e) => setInput(e.target.value)}
              aria-label="Message or Letterboxd HTML"
              placeholder="Paste Letterboxd HTML or type a message…"
              rows={3}
              className="min-w-0 flex-1 resize-none rounded-md bg-white/5 border border-white/10 px-3 py-2 text-sm outline-none focus:border-white/30 font-mono"
              onKeyDown={(e) => {
                if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing) return
                e.preventDefault()
                e.currentTarget.form?.requestSubmit()
              }}
            />
            <div className="flex flex-col gap-2">
              <button
                type="submit"
                disabled={!input.trim() || busy}
                className="rounded-md bg-white text-black text-sm font-medium px-3 py-2 disabled:opacity-40"
              >
                {busy ? "Sending…" : "Send"}
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  clearError()
                  setMessages([])
                }}
                className="rounded-md border border-white/15 text-xs text-white/60 px-2 py-1 hover:text-white"
              >
                Clear
              </button>
            </div>
          </form>
        </section>

        {/* Reviews list panel */}
        <section className={`${mobilePanel === "reviews" ? "flex" : "hidden"} min-h-0 min-w-0 flex-col lg:flex`}>
          <div className="flex shrink-0 items-center justify-between border-b border-white/10 px-4 py-2">
            <h2 className="text-xs font-medium tracking-wider uppercase text-white/60">
              Saved Reviews
            </h2>
            <button
              onClick={loadReviews}
              className="text-[11px] text-white/50 hover:text-white/90"
            >
              Refresh
            </button>
          </div>

          <div className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain p-4">
            {deleteMessage && <output className="block text-xs text-white/75">{deleteMessage}</output>}
            {reviewsLoading && (
              <p className="text-xs text-white/40">Loading…</p>
            )}
            {reviewsError && (
              <p className="text-xs text-red-400">{reviewsError}</p>
            )}
            {!reviewsLoading && reviews.length === 0 && !reviewsError && (
              <p className="text-xs text-white/40">
                No reviews yet. Paste one in the chat to get started.
              </p>
            )}
            <ul className="space-y-2">
              {reviews.map((r) => (
                <li
                  key={r.id}
                  className="flex gap-3 items-start bg-white/5 border border-white/10 rounded-md p-2"
                >
                  {r.poster_url ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img
                      src={r.poster_url}
                      alt={r.title}
                      className="w-10 h-14 object-cover rounded-sm bg-white/5 border border-white/10 shrink-0"
                    />
                  ) : (
                    <div className="w-10 h-14 rounded-sm bg-white/5 border border-white/10 shrink-0" />
                  )}
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-medium truncate">
                        {r.title}
                      </span>
                      {r.year && (
                        <span className="text-[11px] text-white/40">
                          ({r.year})
                        </span>
                      )}
                    </div>
                    <div className="text-[11px] text-white/50 mt-0.5">
                      {r.rating}★ · {r.watched_on}
                      {r.liked && " · liked"}
                      {r.rewatch && " · rewatch"}
                    </div>
                    {r.review && (
                      <details className="mt-1 text-xs text-white/75">
                        <summary className="cursor-pointer truncate">{r.review}</summary>
                        <p className="mt-1 whitespace-pre-wrap break-words">{r.review}</p>
                      </details>
                    )}
                    {r.letterboxd_url && (
                      <a href={r.letterboxd_url} target="_blank" rel="noreferrer" className="text-xs text-white/65 underline">
                        Letterboxd review
                      </a>
                    )}
                  </div>
                  <button
                    onClick={() => onDelete(r)}
                    disabled={deletingId !== null}
                    aria-label={`Delete review for ${r.title}, watched ${r.watched_on}`}
                    className="text-[11px] text-white/65 hover:text-red-400 disabled:opacity-50"
                  >
                    {deletingId === r.id ? "Deleting…" : "Delete"}
                  </button>
                </li>
              ))}
            </ul>
          </div>
        </section>
      </div>
    </main>
  )
}
