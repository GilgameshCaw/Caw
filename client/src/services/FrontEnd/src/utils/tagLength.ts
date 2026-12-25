// Mirror the default in extractHashtagBodies. Check the entire matched tag
// after splitting to avoid turning a prefix of an overlong tag into a link.
export function isOverlongTag(token: string): boolean {
  return /^[#＃$＄]/u.test(token) && token.slice(1).toLowerCase().length > 100
}
