import { normalizeReviewTitle } from "./db"

/** Accept a split only if saved titles cover the entire phrase in exactly one way. */
export function splitSavedReviewTitles(phrase: string, titles: string[]): string[] | null {
  const words = phrase.match(/[\p{L}\p{N}]+/gu) ?? []
  if (words.length < 2 || words.length > 80) return null

  const saved = new Map(titles.map((title) => [normalizeReviewTitle(title), title]))
  const matches = new Map<number, string[][]>([[words.length, [[]]]])
  for (let start = words.length - 1; start >= 0; start--) {
    const splits: string[][] = []
    for (let end = start + 1; end <= words.length && splits.length < 2; end++) {
      const title = saved.get(normalizeReviewTitle(words.slice(start, end).join(" ")))
      if (!title) continue
      for (const remainder of matches.get(end) ?? []) {
        splits.push([title, ...remainder])
        if (splits.length === 2) break
      }
    }
    matches.set(start, splits)
  }

  const complete = matches.get(0)
  return complete?.length === 1 && complete[0].length > 1 ? complete[0] : null
}
