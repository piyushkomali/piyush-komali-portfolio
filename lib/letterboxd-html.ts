import { load } from "cheerio/slim"
import { looksLikeHtml, normalizeLetterboxdUrl } from "./letterboxd"

const entrySelector = "article.production-viewing, article[data-object-name='review']"

// Return null for normal chat messages so they keep using the assistant.
export function parseLetterboxdHtml(text: string, today: string) {
  if (!looksLikeHtml(text)) return null

  const $ = load(text, null, false)
  const entries = $(entrySelector).toArray()
  if (!entries.length) {
    return { error: "No Letterboxd review entries found. Paste the HTML containing the review list." }
  }

  const reviews = entries.map((entry, index) => {
    const row = $(entry)
    const title = row.find(".primaryname").first().text().trim()
    const label = `${title || "Review"} (entry ${index + 1})`
    const links = row.find(".primaryname a, .attribution-detail a.context").toArray()
    const urls = new Set(links.map((link) => {
      try {
        return normalizeLetterboxdUrl($(link).attr("href"))
      } catch {
        return null
      }
    }))
    const letterboxd_url = urls.size === 1 ? [...urls][0] : null
    if (!letterboxd_url) {
      return { error: `${label} needs one valid Letterboxd review URL. Check its permalink and paste the batch again.` }
    }
    if (!title) return { error: `${label} is missing a film title. Check the HTML and paste the batch again.` }

    const reviewBody = row.find(".js-review-body").first()
    reviewBody.find("br").replaceWith("\n")
    reviewBody.find("p, blockquote, li").after("\n\n")
    const year = row.find(".releasedate").first().text().trim()
    const stars = row.find(".inline-rating [aria-label]").first().attr("aria-label") ?? ""
    return {
      title,
      year: /^\d{4}$/.test(year) ? Number(year) : null,
      rating: (stars.match(/★/g)?.length ?? 0) + (stars.includes("½") ? 0.5 : 0),
      liked: row.find(".content-reactions-strip .inline-liked").length > 0,
      rewatch: /\brewatched\b/i.test(row.find(".attribution-detail a.context").text()),
      review: reviewBody.text(),
      watched_on: row.find("time.timestamp").first().attr("datetime") ?? today,
      tags: row.find(".tags a[href*='/tag/']").toArray().map((tag) => $(tag).text().trim()),
      letterboxd_url,
    }
  })

  const errors = reviews.flatMap((review) => review.error ? [review.error] : [])
  if (errors.length) return { error: errors.join(" ") }
  return { reviews }
}
