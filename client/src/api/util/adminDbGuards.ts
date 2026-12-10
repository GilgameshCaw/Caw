/**
 * Pure guards for admin-db routes:
 *  - Explicit Prisma `select` projection for list views (excludes hiddenFields)
 *  - Secret column stripping for detail/PATCH responses
 *  - Strict primitive-only `req.query.filter` validation (prevents Prisma where injection)
 */

export interface AdminDbModelMetaLike {
  listFields: string[]
  writableFields?: string[]
  hiddenFields?: string[]
}

export function buildWritableFieldSet(
  meta: AdminDbModelMetaLike,
  blocklist: ReadonlySet<string>,
): Set<string> {
  const hidden = new Set(meta.hiddenFields ?? [])
  const candidates = meta.writableFields ?? meta.listFields
  return new Set(candidates.filter((f) => !blocklist.has(f) && !hidden.has(f)))
}

export function buildListSelect(meta: AdminDbModelMetaLike): Record<string, true> | undefined {
  if (!meta.hiddenFields || meta.hiddenFields.length === 0) return undefined
  const hidden = new Set(meta.hiddenFields)
  const select: Record<string, true> = {}
  for (const field of meta.listFields) {
    if (!hidden.has(field)) {
      select[field] = true
    }
  }
  return select
}

export function stripHiddenFields<T>(record: T, hiddenFields?: string[]): T {
  if (!hiddenFields || hiddenFields.length === 0 || !record || typeof record !== 'object') {
    return record
  }
  const copy: Record<string, unknown> = { ...(record as Record<string, unknown>) }
  for (const field of hiddenFields) {
    delete copy[field]
  }
  return copy as T
}

export type FilterBuildResult =
  | { ok: true; where: Record<string, string | number | boolean> }
  | { ok: false; error: string }

export function buildValidatedFilterWhere(
  filterRaw: string | undefined,
  meta: AdminDbModelMetaLike,
): FilterBuildResult {
  if (!filterRaw) return { ok: true, where: {} }

  let parsed: unknown
  try {
    parsed = JSON.parse(filterRaw)
  } catch {
    return { ok: false, error: 'Invalid filter parameter' }
  }

  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'Invalid filter parameter' }
  }

  const allowed = new Set(meta.listFields)
  const hidden = new Set(meta.hiddenFields ?? [])
  const where: Record<string, string | number | boolean> = {}

  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (
      key === '__proto__' ||
      key === 'constructor' ||
      key === 'prototype' ||
      !allowed.has(key) ||
      hidden.has(key)
    ) {
      return { ok: false, error: `Unsupported filter field: ${key}` }
    }

    if (value === '' || value === null || value === undefined) continue

    if (typeof value === 'boolean') {
      where[key] = value
      continue
    }
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) {
        return { ok: false, error: 'Filter values must be primitives' }
      }
      where[key] = value
      continue
    }
    if (typeof value === 'string') {
      const trimmed = value.trim()
      const numVal = Number(trimmed)
      where[key] = trimmed !== '' && Number.isFinite(numVal) ? numVal : value
      continue
    }

    // Reject nested objects (Prisma operators like { contains, gt, some }) and arrays
    return { ok: false, error: 'Filter values must be primitives' }
  }

  return { ok: true, where }
}
