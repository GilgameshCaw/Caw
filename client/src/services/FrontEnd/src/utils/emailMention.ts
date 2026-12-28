// Match common ASCII email shapes only. The renderer may split a domain
// at a dot or hyphen, so inspect the original text at this exact occurrence.
const emailDomain = /(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}(?![a-z0-9_-])/iy

export function isEmailMention(text: string, at: number): boolean {
  if (text[at] !== '@') return false

  // Match the local-part ending without scanning the entire prefix.
  let i = at - 1
  while (i >= 0 && /[_%+-]/.test(text.charAt(i))) i--
  if (i < 0 || !/[a-z0-9]/i.test(text.charAt(i))) return false

  // Sticky matching starts immediately after this @, even on repeated calls.
  emailDomain.lastIndex = at + 1
  return emailDomain.test(text)
}
