import { HASHTAG_REGEX, MENTION_REGEX, isValidTagBody } from './hashtagRegex'

// Match the HTTP(S) boundaries in linkifyText.tsx, including /s/ paths.
const URL_REGEX_SOURCE = 'https?:\\/\\/[^\\s<>"\'{}|\\\\^`\\[\\]]+[^\\s<>"\'{}|\\\\^`\\[\\].,!?;:)\\]]';

// Leftmost token wins. Consume tags too, so #https does not start a URL.
// Only MENTION_REGEX contributes a body in capture group 1.
const SEARCH_TOKEN = new RegExp(
  [URL_REGEX_SOURCE, MENTION_REGEX.source, HASHTAG_REGEX.source].join('|'),
  'gu',
)

// Check the original text because a mention can end before a dot or hyphen.
// This is a heuristic for common ASCII addresses, not full email validation.
const EMAIL_DOMAIN = /(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}(?![a-z0-9_-])/iy

function isEmailMention(text: string, at: number): boolean {
  if (text[at] !== '@') return false
  let i = at - 1
  while (i >= 0 && /[_%+-]/.test(text.charAt(i))) i--
  if (i < 0 || !/[a-z0-9]/i.test(text.charAt(i))) return false

  // Reset the sticky matcher for each occurrence, including repeated calls.
  EMAIL_DOMAIN.lastIndex = at + 1
  return EMAIL_DOMAIN.test(text)
}

export function extractSearchMentions(text: string): string[] {
  const out: string[] = []
  for (const match of text.matchAll(SEARCH_TOKEN)) {
    if (match[1] === undefined) continue
    if (isEmailMention(text, match.index)) continue
    const body = match[1].toLowerCase()
    if (isValidTagBody(body)) out.push(body)
  }
  return out
}
