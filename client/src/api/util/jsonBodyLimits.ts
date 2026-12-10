import express from 'express'

export const TRANSLATE_JSON_LIMIT = '16kb'
export const UPLOAD_JSON_LIMIT = '50mb'
export const DEFAULT_JSON_LIMIT = '1mb'

/**
 * Mount scoped JSON body parsers so only /api/upload accepts 50 MB payloads,
 * /api/translate keeps its tight 16 KB cap, and all other routes default to
 * 1 MB. Express's json() parser marks req._body = true once parsed, so a
 * subsequent global json() middleware becomes a no-op for already-parsed
 * /api/translate and /api/upload requests.
 */
export function mountJsonBodyParsers(app: express.Application): void {
  app.use('/api/translate', express.json({ limit: TRANSLATE_JSON_LIMIT }))
  app.use('/api/upload', express.json({ limit: UPLOAD_JSON_LIMIT }))
  app.use(express.json({ limit: DEFAULT_JSON_LIMIT }))
}
