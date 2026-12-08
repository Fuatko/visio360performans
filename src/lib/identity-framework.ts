/** Kuruma özgü kimlik çerçevesi — organizations.settings.identity_framework */

export type LocalizedText = Record<string, string>

export type IdentityCriterion = {
  id: string
  name: LocalizedText
  desc?: LocalizedText
  /** false → kurumda geçerli değil; rapor/AI/ortalama dışında */
  applicable?: boolean
  not_applicable_reason?: LocalizedText
}

export type IdentityDimension = {
  id: string
  name: LocalizedText
  criteria: IdentityCriterion[]
}

export type IdentityFramework = {
  key: string
  version: string
  name: LocalizedText
  source?: string
  scale: {
    min: number
    max: number
    labels: Record<string, LocalizedText>
  }
  dimensions: IdentityDimension[]
}

/** question_map: banka question_code → ölçüt id listesi (ilk = birincil) */
export type IdentityConfig = {
  framework: IdentityFramework
  question_map: Record<string, string[]>
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

function asLocalized(v: unknown): LocalizedText | null {
  if (!isPlainObject(v)) return null
  const out: LocalizedText = {}
  for (const [k, val] of Object.entries(v)) {
    if (typeof val === 'string' && val.trim()) out[k] = val
  }
  return Object.keys(out).length ? out : null
}

function parseCriterion(raw: unknown): IdentityCriterion | null {
  if (!isPlainObject(raw)) return null
  const id = typeof raw.id === 'string' ? raw.id.trim() : ''
  const name = asLocalized(raw.name)
  if (!id || !name) return null
  const c: IdentityCriterion = { id, name }
  const desc = asLocalized(raw.desc)
  if (desc) c.desc = desc
  if (raw.applicable === false) c.applicable = false
  else if (raw.applicable === true) c.applicable = true
  const reason = asLocalized(raw.not_applicable_reason)
  if (reason) c.not_applicable_reason = reason
  return c
}

function parseDimension(raw: unknown): IdentityDimension | null {
  if (!isPlainObject(raw)) return null
  const id = typeof raw.id === 'string' ? raw.id.trim() : ''
  const name = asLocalized(raw.name)
  if (!id || !name) return null
  const criteriaRaw = Array.isArray(raw.criteria) ? raw.criteria : []
  const criteria = criteriaRaw.map(parseCriterion).filter((c): c is IdentityCriterion => !!c)
  if (!criteria.length) return null
  return { id, name, criteria }
}

function parseFramework(raw: unknown): IdentityFramework | null {
  if (!isPlainObject(raw)) return null
  const key = typeof raw.key === 'string' ? raw.key.trim() : ''
  const version = typeof raw.version === 'string' ? raw.version.trim() : ''
  const name = asLocalized(raw.name)
  if (!key || !version || !name) return null
  const scaleRaw = isPlainObject(raw.scale) ? raw.scale : null
  if (!scaleRaw) return null
  const min = Number(scaleRaw.min)
  const max = Number(scaleRaw.max)
  if (!Number.isFinite(min) || !Number.isFinite(max) || max <= min) return null
  const labelsRaw = isPlainObject(scaleRaw.labels) ? scaleRaw.labels : {}
  const labels: Record<string, LocalizedText> = {}
  for (const [lk, lv] of Object.entries(labelsRaw)) {
    const loc = asLocalized(lv)
    if (loc) labels[lk] = loc
  }
  const dimsRaw = Array.isArray(raw.dimensions) ? raw.dimensions : []
  const dimensions = dimsRaw.map(parseDimension).filter((d): d is IdentityDimension => !!d)
  if (!dimensions.length) return null
  const fw: IdentityFramework = {
    key,
    version,
    name,
    scale: { min, max, labels },
    dimensions,
  }
  if (typeof raw.source === 'string' && raw.source.trim()) fw.source = raw.source.trim()
  return fw
}

function parseQuestionMap(raw: unknown): Record<string, string[]> | null {
  if (!isPlainObject(raw)) return null
  const out: Record<string, string[]> = {}
  for (const [code, val] of Object.entries(raw)) {
    const c = String(code || '').trim()
    if (!c || !Array.isArray(val)) continue
    const ids = val.map((x) => String(x || '').trim()).filter(Boolean)
    if (ids.length) out[c] = ids
  }
  return Object.keys(out).length ? out : null
}

/** organizations.settings içinden okur; bozuksa null (patlamaz). */
export function readIdentityConfig(settings: unknown): IdentityConfig | null {
  if (!isPlainObject(settings)) return null
  const block = settings.identity_framework
  if (!isPlainObject(block)) return null
  const framework = parseFramework(block.framework)
  const question_map = parseQuestionMap(block.question_map)
  if (!framework || !question_map) return null
  return { framework, question_map }
}

export function flattenCriteria(fw: IdentityFramework): IdentityCriterion[] {
  const out: IdentityCriterion[] = []
  for (const d of fw.dimensions) out.push(...d.criteria)
  return out
}

export function criterionById(fw: IdentityFramework, id: string): IdentityCriterion | null {
  const want = String(id || '').trim()
  if (!want) return null
  for (const d of fw.dimensions) {
    const hit = d.criteria.find((c) => c.id === want)
    if (hit) return hit
  }
  return null
}

export function dimensionOfCriterion(
  fw: IdentityFramework,
  criterionId: string
): IdentityDimension | null {
  const want = String(criterionId || '').trim()
  if (!want) return null
  for (const d of fw.dimensions) {
    if (d.criteria.some((c) => c.id === want)) return d
  }
  return null
}

export function isCriterionApplicable(c: IdentityCriterion): boolean {
  return c.applicable !== false
}
