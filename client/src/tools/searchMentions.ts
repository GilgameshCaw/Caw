import { HASHTAG_REGEX, MENTION_REGEX, isValidTagBody } from './hashtagRegex'

// Match the HTTP(S) boundaries in linkifyText.tsx, including /s/ paths.
const URL_REGEX_SOURCE = 'https?:\\/\\/[^\\s<>"\'{}|\\\\^`\\[\\]]+[^\\s<>"\'{}|\\\\^`\\[\\].,!?;:)\\]]';

// Leftmost token wins. Consume tags too, so #https does not start a URL.
// Only MENTION_REGEX contributes a body in capture group 1.
const SEARCH_TOKEN = new RegExp(
  [URL_REGEX_SOURCE, MENTION_REGEX.source, HASHTAG_REGEX.source].join('|'),
  'gu',
)

export function extractSearchMentions(text: string): string[] {
  const out: string[] = []
  for (const match of text.matchAll(SEARCH_TOKEN)) {
    if (match[1] === undefined) continue
    const body = match[1].toLowerCase()
    if (isValidTagBody(body)) out.push(body)
  }
  return out
}
