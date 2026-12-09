/**
 * Birleşik anket AI önbelleği — şema değişikliği yok.
 * Kayıt, sıralı id listesinin ilk anketine yazılır; payload kökünde
 * `__combined_ids` ile tek-anket satırlarından ayrılır.
 */

export const COMBINED_IDS_KEY = '__combined_ids' as const

export function normalizeSurveyIds(raw: Array<string | null | undefined>): string[] {
  return Array.from(
    new Set(raw.map((x) => String(x || '').trim()).filter(Boolean))
  ).sort()
}

export function combinedAnchorId(ids: string[]): string | null {
  const n = normalizeSurveyIds(ids)
  return n[0] || null
}

export function withCombinedIdsMeta<T extends Record<string, unknown>>(report: T, ids: string[]): T & {
  [COMBINED_IDS_KEY]: string[]
} {
  return { ...report, [COMBINED_IDS_KEY]: normalizeSurveyIds(ids) }
}

export function stripCombinedIdsMeta<T extends Record<string, unknown>>(payload: T | null | undefined): Omit<T, typeof COMBINED_IDS_KEY> | null {
  if (!payload || typeof payload !== 'object') return null
  const { [COMBINED_IDS_KEY]: _drop, ...rest } = payload as T & { [COMBINED_IDS_KEY]?: string[] }
  return rest as Omit<T, typeof COMBINED_IDS_KEY>
}

export function payloadMatchesCombinedIds(payload: unknown, ids: string[]): boolean {
  if (!payload || typeof payload !== 'object') return false
  const raw = (payload as Record<string, unknown>)[COMBINED_IDS_KEY]
  if (!Array.isArray(raw)) return false
  const got = normalizeSurveyIds(raw.map((x) => String(x)))
  const want = normalizeSurveyIds(ids)
  if (got.length !== want.length) return false
  return got.every((id, i) => id === want[i])
}

export function payloadIsSingleSurvey(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object') return true
  return !Array.isArray((payload as Record<string, unknown>)[COMBINED_IDS_KEY])
}
