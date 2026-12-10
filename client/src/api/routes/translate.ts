/**
 * Server-side Translation Proxy (/api/translate)
 *
 * Overview:
 * - Provides node-level translation proxying to eliminate browser CORS issues,
 *   protect external API credentials from client exposure, and reduce external
 *   API consumption via a shared in-memory LRU cache.
 *
 * Zero-Config Out of the Box:
 * - By default (without any API keys configured), the node transparently falls back
 *   to the keyless, free public MyMemory API.
 * - Node operators may optionally configure API keys in `.env` to enable higher-quality
 *   or higher-quota translation providers.
 *
 * Provider Fallback Hierarchy:
 *   1. Google Gemini (LLM): Fast and context-aware AI translation (requires GEMINI_API_KEY).
 *      Default model: gemini-3.5-flash-lite (generous 500 RPD free tier).
 *   2. DeepL API: High-precision translation (requires DEEPL_API_KEY).
 *   3. Google Cloud Translation API (v2): (requires GOOGLE_TRANSLATE_API_KEY).
 *   4. MyMemory API: Free keyless fallback (always enabled, default tier).
 *
 * Privacy & Security:
 *   - E2EE Direct Messages pass `isPrivate: true`. Private content is NEVER cached
 *     in memory to prevent sensitive text from persisting on node servers.
 *   - Per-IP rate limiting (30 req/min) prevents abusive scraping and API quota exhaustion.
 */

import { Router, type Request } from 'express'
import rateLimit from 'express-rate-limit'

const router = Router()

// Per-IP rate limit: 30 requests per minute per IP.
// Prevents automated bots from draining API quotas or hammering node resources.
const translateRateLimit = rateLimit({
  windowMs: 60_000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Translation rate limit exceeded. Please try again in a minute.' },
})

// Test hooks for dependency injection without wrapping the module-level router.
export const __translateTestHooks: {
  env?: NodeJS.ProcessEnv
  fetchImpl?: typeof fetch
  extractSession?: (req: Request) => Promise<void>
  clearCache: () => void
} = {
  clearCache: () => {
    translationCache.clear()
  },
}

const getEnv = () => __translateTestHooks.env ?? process.env
const getFetch = () => __translateTestHooks.fetchImpl ?? fetch
const runExtractSession = async (req: Request): Promise<void> => {
  if (__translateTestHooks.extractSession) {
    return __translateTestHooks.extractSession(req)
  }
  const { extractSession } = await import('../middleware/auth')
  return extractSession(req)
}

interface CacheEntry {
  text: string
  sourceLanguage: string
  timestamp: number
}

// In-memory LRU cache to minimize external API consumption and eliminate redundant calls
const MAX_CACHE_SIZE = 2000
const translationCache = new Map<string, CacheEntry>()

function getCacheKey(text: string, targetLang: string, sourceLang?: string): string {
  return `${sourceLang || 'auto'}:${targetLang}:${text.trim()}`
}

function getFromCache(key: string): CacheEntry | null {
  const entry = translationCache.get(key)
  if (!entry) return null
  // Refresh LRU order (delete and re-insert)
  translationCache.delete(key)
  translationCache.set(key, entry)
  return entry
}

function setToCache(key: string, value: CacheEntry): void {
  if (translationCache.size >= MAX_CACHE_SIZE) {
    // Evict oldest entry (first key in iteration order)
    const oldestKey = translationCache.keys().next().value
    if (oldestKey) translationCache.delete(oldestKey)
  }
  translationCache.set(key, value)
}

/**
 * Translate via Google Gemini (LLM)
 * Optional provider: free tier available via Google AI Studio, fast and context-aware.
 */
async function translateWithGemini(
  text: string,
  targetLang: string,
  sourceLang?: string,
): Promise<{ text: string; sourceLanguage: string } | null> {
  const env = getEnv()
  const apiKey = env.GEMINI_API_KEY
  if (!apiKey) return null
  const model = env.GEMINI_MODEL || 'gemini-3.5-flash-lite'
  try {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`

    const systemPrompt =
      `You are a neutral, accurate, and faithful translator for social media posts.\n` +
      `Translate the following post text into target language code "${targetLang}"${sourceLang && sourceLang !== 'auto' ? ` from source language "${sourceLang}"` : ''}.\n` +
      `Guidelines:\n` +
      `- Provide an accurate, natural, and balanced translation that faithfully conveys the meaning and tone of the original post without exaggeration.\n` +
      `- Translate all sentences and text naturally into the target language.\n` +
      `- Do NOT insert extra words, slang, colloquialisms, or emojis that are not in the original text.\n` +
      `- Preserve proper nouns, usernames (@mentions), hashtags (#tags), URLs, and financial/token tickers (e.g. $CAW, ETH). Widely recognized acronyms (e.g. WAGMI, LFG, gm) may be kept in uppercase Latin if commonly used untranslated.\n` +
      `- Return ONLY a valid raw JSON object with keys "text" and "sourceLanguage".\n` +
      `- "text" must be the translated string.\n` +
      `- "sourceLanguage" must be the 2-letter ISO language code of the original text (e.g. "en", "ja").\n` +
      `- Do NOT wrap the JSON in Markdown code fences (no \`\`\`json). Do NOT add extra conversational commentary.`

    const response = await getFetch()(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify({
        systemInstruction: {
          parts: [{ text: systemPrompt }],
        },
        contents: [
          {
            parts: [{ text }],
          },
        ],
        generationConfig: {
          temperature: 0.1,
          maxOutputTokens: 1000,
          responseMimeType: 'application/json',
          responseSchema: {
            type: 'OBJECT',
            properties: {
              text: { type: 'STRING' },
              sourceLanguage: { type: 'STRING' },
            },
            required: ['text', 'sourceLanguage'],
          },
        },
      }),
      signal: AbortSignal.timeout(8000),
    })

    if (!response.ok) {
      console.warn(`[translate:Gemini] HTTP ${response.status}: ${await response.text().catch(() => '')}`)
      return null
    }

    const data = await response.json()
    const rawOutput = data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim()
    if (!rawOutput) return null

    // Parse JSON output strictly; fail closed so raw LLM output never leaks on injection/malformed JSON.
    try {
      const cleanJson = rawOutput.replace(/^```json\s*/i, '').replace(/^```\s*/i, '').replace(/\s*```$/, '').trim()
      const parsed = JSON.parse(cleanJson)
      if (typeof parsed?.text === 'string' && parsed.text.trim().length > 0) {
        const detected =
          typeof parsed.sourceLanguage === 'string' && parsed.sourceLanguage.trim().length > 0
            ? parsed.sourceLanguage.trim().toLowerCase()
            : (sourceLang || 'auto').toLowerCase()
        return {
          text: parsed.text.trim(),
          sourceLanguage: detected,
        }
      }
    } catch {
      return null
    }

    return null
  } catch (err) {
    console.warn('[translate:Gemini] fetch error:', err)
    return null
  }
}

/**
 * Translate via DeepL API Free or Pro
 */
async function translateWithDeepL(
  text: string,
  targetLang: string,
  sourceLang?: string,
): Promise<{ text: string; sourceLanguage: string } | null> {
  const apiKey = getEnv().DEEPL_API_KEY
  if (!apiKey) return null
  try {
    const isFreePlan = apiKey.endsWith(':fx') || !apiKey.includes('-')
    const endpoint = isFreePlan
      ? 'https://api-free.deepl.com/v2/translate'
      : 'https://api.deepl.com/v2/translate'

    // DeepL target language mapping (e.g. EN -> EN-US, JA -> JA)
    let deepLTarget = targetLang.toUpperCase()
    if (deepLTarget === 'EN') deepLTarget = 'EN-US'

    const params = new URLSearchParams()
    params.set('text', text)
    params.set('target_lang', deepLTarget)
    if (sourceLang && sourceLang !== 'auto') {
      params.set('source_lang', sourceLang.toUpperCase())
    }

    const response = await getFetch()(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `DeepL-Auth-Key ${apiKey}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: params.toString(),
      signal: AbortSignal.timeout(6000),
    })

    if (!response.ok) {
      console.warn(`[translate:DeepL] HTTP ${response.status}: ${await response.text().catch(() => '')}`)
      return null
    }

    const data = await response.json()
    const first = data?.translations?.[0]
    if (first?.text) {
      const detected = (first.detected_source_language || '').toLowerCase()
      return { text: first.text, sourceLanguage: detected }
    }
    return null
  } catch (err) {
    console.warn('[translate:DeepL] fetch error:', err)
    return null
  }
}

/**
 * Translate via Google Cloud Translation API (v2)
 */
async function translateWithGoogleCloud(
  text: string,
  targetLang: string,
  sourceLang?: string,
): Promise<{ text: string; sourceLanguage: string } | null> {
  const apiKey = getEnv().GOOGLE_TRANSLATE_API_KEY
  if (!apiKey) return null
  try {
    const endpoint = 'https://translation.googleapis.com/language/translate/v2'
    const bodyPayload: Record<string, string> = {
      q: text,
      target: targetLang,
      format: 'text',
    }
    if (sourceLang && sourceLang !== 'auto') {
      bodyPayload.source = sourceLang
    }

    const response = await getFetch()(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': apiKey,
      },
      body: JSON.stringify(bodyPayload),
      signal: AbortSignal.timeout(6000),
    })

    if (!response.ok) {
      console.warn(`[translate:GoogleCloud] HTTP ${response.status}: ${await response.text().catch(() => '')}`)
      return null
    }

    const data = await response.json()
    const trans = data?.data?.translations?.[0]
    if (trans?.translatedText) {
      const detected = (trans.detectedSourceLanguage || '').toLowerCase()
      return { text: trans.translatedText, sourceLanguage: detected }
    }
    return null
  } catch (err) {
    console.warn('[translate:GoogleCloud] fetch error:', err)
    return null
  }
}

/**
 * Fallback to MyMemory Public API (free, keyless)
 */
async function translateWithMyMemory(
  text: string,
  targetLang: string,
  sourceLang?: string,
): Promise<{ text: string; sourceLanguage: string } | null> {
  try {
    const sl = sourceLang && sourceLang !== 'auto' ? sourceLang : 'autodetect'
    const langpair = `${sl}|${targetLang}`
    const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(text)}&langpair=${langpair}`

    const response = await getFetch()(url, {
      signal: AbortSignal.timeout(6000),
    })

    if (!response.ok) return null
    const data = await response.json()

    // Status 200 with valid translatedText
    if (data?.responseStatus === 200 || data?.responseStatus === '200') {
      const txt = data?.responseData?.translatedText
      if (txt && !txt.includes('PLEASE SELECT TWO DISTINCT LANGUAGES')) {
        const detected = (data?.responseData?.detectedLanguage || '').toLowerCase()
        return { text: txt, sourceLanguage: detected }
      }
    }
    return null
  } catch (err) {
    console.warn('[translate:MyMemory] fetch error:', err)
    return null
  }
}

/**
 * POST /api/translate
 * Body: { text: string, targetLang: string, sourceLang?: string, isPrivate?: boolean }
 */
router.post('/', translateRateLimit, (async (req: any, res: any): Promise<void> => {
  try {
    const { text, targetLang, sourceLang } = req.body ?? {}
    const isPrivate = Boolean(req.body?.isPrivate)

    if (isPrivate) {
      await runExtractSession(req)
      if (!req.sessionData) {
        res.status(401).json({ error: 'Authentication required for private translation' })
        return
      }
    }

    if (!text || typeof text !== 'string' || !text.trim()) {
      res.status(400).json({ error: 'Field "text" is required and must be non-empty' })
      return
    }

    if (text.length > 2000) {
      res.status(400).json({ error: 'Field "text" exceeds maximum allowed length of 2,000 characters' })
      return
    }

    if (!targetLang || typeof targetLang !== 'string') {
      res.status(400).json({ error: 'Field "targetLang" is required' })
      return
    }

    const trimmedText = text.trim()
    const cleanTarget = targetLang.split('-')[0].toLowerCase()
    const cleanSource = sourceLang ? sourceLang.split('-')[0].toLowerCase() : undefined

    // cleanTarget/cleanSource flow unsanitized into the Gemini prompt string
    // and the MyMemory/Google Cloud query URLs below -- an unvalidated value
    // here is a prompt-injection vector into the LLM path and a URL-injection
    // vector into the HTTP fallback paths. ISO 639-1/639-2 language codes are
    // always 2-3 lowercase letters, so gate on that shape before either use.
    // (Found in review by @nyaromesama.)
    const LANG_CODE_RE = /^[a-z]{2,3}$/
    if (!LANG_CODE_RE.test(cleanTarget)) {
      res.status(400).json({ error: 'Field "targetLang" must be a 2-3 letter language code' })
      return
    }
    if (cleanSource && !LANG_CODE_RE.test(cleanSource)) {
      res.status(400).json({ error: 'Field "sourceLang" must be a 2-3 letter language code' })
      return
    }

    // If source and target are explicitly identical, return original
    if (cleanSource && cleanSource === cleanTarget) {
      res.json({
        text: trimmedText,
        sourceLanguage: cleanSource,
        targetLanguage: cleanTarget,
        cached: false,
      })
      return
    }

    // Check in-memory LRU cache first
    // PRIVACY AUDIT GUARD: Never read from cache for private content (e.g. E2EE DMs)
    const cacheKey = getCacheKey(trimmedText, cleanTarget, cleanSource)
    if (!isPrivate) {
      const cached = getFromCache(cacheKey)
      if (cached) {
        res.json({
          text: cached.text,
          sourceLanguage: cached.sourceLanguage,
          targetLanguage: cleanTarget,
          cached: true,
        })
        return
      }
    }

    // Multi-tier fallback order:
    // 1. Google Gemini (Context-aware Web3 translation, if configured)
    // 2. DeepL API (if configured)
    // 3. Google Cloud Translation API (if configured)
    // 4. MyMemory Public API (zero-config keyless free fallback)
    let result = await translateWithGemini(trimmedText, cleanTarget, cleanSource)
    if (!result) {
      result = await translateWithDeepL(trimmedText, cleanTarget, cleanSource)
    }
    if (!result) {
      result = await translateWithGoogleCloud(trimmedText, cleanTarget, cleanSource)
    }
    if (!result && !isPrivate) {
      result = await translateWithMyMemory(trimmedText, cleanTarget, cleanSource)
    }

    if (!result) {
      res.status(503).json({
        error: 'Translation services temporarily unavailable',
      })
      return
    }

    // PRIVACY AUDIT GUARD: Never store private content (E2EE DMs) in memory cache
    if (!isPrivate) {
      const cacheEntry: CacheEntry = {
        text: result.text,
        sourceLanguage: result.sourceLanguage,
        timestamp: Date.now(),
      }
      setToCache(cacheKey, cacheEntry)
    }

    res.json({
      text: result.text,
      sourceLanguage: result.sourceLanguage,
      targetLanguage: cleanTarget,
      cached: false,
    })
  } catch (error: any) {
    console.error('POST /api/translate error:', error)
    res.status(500).json({ error: 'Internal server error during translation' })
  }
}) as any)

export default router
