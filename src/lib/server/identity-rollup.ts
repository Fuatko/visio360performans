/**
 * Anket analitiğini kimlik çerçevesi ölçüt/boyut seviyesine toplar.
 * Ham cevaba SQL atılmaz — yalnız computeSurveyAnalytics çıktısı + question_map.
 */

import {
  criterionById,
  dimensionOfCriterion,
  isCriterionApplicable,
  type IdentityConfig,
  type IdentityCriterion,
  type IdentityFramework,
} from '@/lib/identity-framework'
import { CHANNEL_MIN, type SurveyAnalytics, type QuestionAnalytics } from '@/lib/server/survey-analytics'

export type IdentityQuestionRef = {
  questionId: string
  questionCode: string
  text: string
  role: 'primary' | 'secondary'
  scoredAverage: number | null
  scoredAnswered: number
  noOpinion: number
}

export type IdentityCriterionRollup = {
  id: string
  name: Record<string, string>
  desc?: Record<string, string>
  /** false → hiç gösterilmez (bu yapıya zaten girmez) */
  applicable: true
  covered: boolean
  /** Topluluğun algı puanı (çerçeve ölçeğinde). Kanıta dayalı öz-değerlendirme DEĞİL. */
  perceptionScore: number | null
  /** Ham anket ölçeğindeki ağırlıklı ortalama (dönüştürülmeden önce). */
  perceptionScoreRaw: number | null
  scoredAnswered: number
  noOpinion: number
  noOpinionPct: number
  primaryQuestions: IdentityQuestionRef[]
  relatedQuestions: IdentityQuestionRef[]
  /** Eğitmenlerin kanıta dayalı kendi derecesi — şimdilik boş yer tutucu. */
  selfAssessment: number | null
}

export type IdentityDimensionRollup = {
  id: string
  name: Record<string, string>
  covered: boolean
  perceptionScore: number | null
  perceptionScoreRaw: number | null
  scoredAnswered: number
  noOpinion: number
  noOpinionPct: number
  criteria: IdentityCriterionRollup[]
  selfAssessment: number | null
}

export type IdentityChannelRollup = {
  id: string
  label: string
  group_label: string | null
  responses: number
  suppressed: boolean
  /** Eşik altıysa null — CHANNEL_MIN bypass edilmez. */
  dimensionScores: Array<{ id: string; perceptionScore: number | null }> | null
}

export type IdentityRollup = {
  frameworkKey: string
  frameworkVersion: string
  frameworkName: Record<string, string>
  scale: IdentityFramework['scale']
  dimensions: IdentityDimensionRollup[]
  /** applicable:false ölçütler — yalnız ayar/meta için; raporda gösterilmez */
  notApplicableCriteria: Array<{
    id: string
    name: Record<string, string>
    reason?: Record<string, string>
  }>
  /** applicable ama bağlı soru yok */
  uncoveredCriteria: Array<{ id: string; name: Record<string, string>; dimensionId: string }>
  channels?: IdentityChannelRollup[]
}

export function scaleToFramework(
  avg: number,
  lo: number,
  hi: number,
  scale: { min: number; max: number }
): number | null {
  if (!Number.isFinite(avg) || !Number.isFinite(lo) || !Number.isFinite(hi)) return null
  if (hi === lo) return null
  const t = (avg - lo) / (hi - lo)
  const v = scale.min + t * (scale.max - scale.min)
  if (!Number.isFinite(v)) return null
  return Math.round(v * 100) / 100
}

function round2(n: number) {
  return Math.round(n * 100) / 100
}

function weightedMean(
  items: Array<{ value: number; weight: number }>
): { mean: number; weight: number } | null {
  let sum = 0
  let w = 0
  for (const it of items) {
    if (!Number.isFinite(it.value) || !Number.isFinite(it.weight) || it.weight <= 0) continue
    sum += it.value * it.weight
    w += it.weight
  }
  if (w <= 0) return null
  return { mean: sum / w, weight: w }
}

function inferScaleBounds(_questions: QuestionAnalytics[]): { lo: number; hi: number } {
  // Likert varsayılan 1–5; puanlı seçmeli sorularda averageNormalized varsa
  // ham scoredAverage kendi ölçeğindedir — dönüşüm için 1–5 normalize kullan.
  return { lo: 1, hi: 5 }
}

type MappedQ = {
  q: QuestionAnalytics
  code: string
  primaryId: string
  secondaryIds: string[]
  /** Ortalama için kullanılacak değer (1–5 normalize tercih). */
  value: number
  weight: number
}

function pickScore(q: QuestionAnalytics): { value: number; weight: number } | null {
  const weight = Number(q.scoredAnswered) || 0
  if (weight <= 0) return null
  if (typeof q.averageNormalized === 'number' && Number.isFinite(q.averageNormalized)) {
    return { value: q.averageNormalized, weight }
  }
  if (typeof q.scoredAverage === 'number' && Number.isFinite(q.scoredAverage)) {
    return { value: q.scoredAverage, weight }
  }
  if (typeof q.average === 'number' && Number.isFinite(q.average)) {
    return { value: q.average, weight }
  }
  return null
}

/**
 * @param questionCodeById survey_questions.id → banka question_code
 */
export function computeIdentityRollup(
  analytics: SurveyAnalytics,
  config: IdentityConfig,
  questionCodeById: Record<string, string>
): IdentityRollup {
  const fw = config.framework
  const { lo, hi } = inferScaleBounds(analytics.questions)
  const codeById = questionCodeById || {}

  const mapped: MappedQ[] = []
  for (const q of analytics.questions) {
    const code = String(codeById[q.question_id] || '').trim()
    if (!code) continue
    const ids = config.question_map[code]
    if (!ids?.length) continue
    const primaryId = ids[0]
    const secondaryIds = ids.slice(1)
    const scored = pickScore(q)
    mapped.push({
      q,
      code,
      primaryId,
      secondaryIds,
      value: scored?.value ?? NaN,
      weight: scored?.weight ?? 0,
    })
  }

  const notApplicableCriteria: IdentityRollup['notApplicableCriteria'] = []
  for (const c of fw.dimensions.flatMap((d) => d.criteria)) {
    if (!isCriterionApplicable(c)) {
      notApplicableCriteria.push({
        id: c.id,
        name: c.name,
        reason: c.not_applicable_reason,
      })
    }
  }

  const buildCriterion = (c: IdentityCriterion): IdentityCriterionRollup | null => {
    if (!isCriterionApplicable(c)) return null
    const primaries = mapped.filter((m) => m.primaryId === c.id)
    const related = mapped.filter((m) => m.secondaryIds.includes(c.id))
    const scoreItems = primaries
      .filter((m) => m.weight > 0 && Number.isFinite(m.value))
      .map((m) => ({ value: m.value, weight: m.weight }))
    const wm = weightedMean(scoreItems)
    const scoredAnswered = primaries.reduce((a, m) => a + (Number(m.q.scoredAnswered) || 0), 0)
    const noOpinion = primaries.reduce((a, m) => a + (Number(m.q.noOpinion) || 0), 0)
    const denom = scoredAnswered + noOpinion
    const covered = primaries.length > 0 && !!wm
    const raw = wm ? round2(wm.mean) : null
    const perceptionScore =
      raw != null ? scaleToFramework(raw, lo, hi, fw.scale) : null

    const toRef = (m: MappedQ, role: 'primary' | 'secondary'): IdentityQuestionRef => ({
      questionId: m.q.question_id,
      questionCode: m.code,
      text: m.q.text,
      role,
      scoredAverage: Number.isFinite(m.value) ? round2(m.value) : null,
      scoredAnswered: Number(m.q.scoredAnswered) || 0,
      noOpinion: Number(m.q.noOpinion) || 0,
    })

    return {
      id: c.id,
      name: c.name,
      desc: c.desc,
      applicable: true,
      covered: !!covered,
      perceptionScore: covered ? perceptionScore : null,
      perceptionScoreRaw: covered ? raw : null,
      scoredAnswered,
      noOpinion,
      noOpinionPct: denom > 0 ? round2((noOpinion / denom) * 100) : 0,
      primaryQuestions: primaries.map((m) => toRef(m, 'primary')),
      relatedQuestions: related.map((m) => toRef(m, 'secondary')),
      selfAssessment: null,
    }
  }

  const uncoveredCriteria: IdentityRollup['uncoveredCriteria'] = []
  const dimensions: IdentityDimensionRollup[] = []

  for (const d of fw.dimensions) {
    const criteria: IdentityCriterionRollup[] = []
    for (const c of d.criteria) {
      const row = buildCriterion(c)
      if (!row) continue
      criteria.push(row)
      if (!row.covered) {
        uncoveredCriteria.push({ id: c.id, name: c.name, dimensionId: d.id })
      }
    }
    // Tüm ölçütler kapsam dışıysa boyut hiç gösterilmez
    if (!criteria.length) continue

    const dimItems = criteria
      .filter((c) => c.covered && c.perceptionScoreRaw != null && c.scoredAnswered > 0)
      .map((c) => ({ value: c.perceptionScoreRaw as number, weight: c.scoredAnswered }))
    const wm = weightedMean(dimItems)
    const scoredAnswered = criteria.reduce((a, c) => a + c.scoredAnswered, 0)
    const noOpinion = criteria.reduce((a, c) => a + c.noOpinion, 0)
    const denom = scoredAnswered + noOpinion
    const raw = wm ? round2(wm.mean) : null
    const covered = !!wm
    dimensions.push({
      id: d.id,
      name: d.name,
      covered,
      perceptionScore: covered && raw != null ? scaleToFramework(raw, lo, hi, fw.scale) : null,
      perceptionScoreRaw: covered ? raw : null,
      scoredAnswered,
      noOpinion,
      noOpinionPct: denom > 0 ? round2((noOpinion / denom) * 100) : 0,
      criteria,
      selfAssessment: null,
    })
  }

  const channels: IdentityChannelRollup[] | undefined = analytics.channels?.map((ch) => {
    const suppressed = ch.suppressed || (ch.responses > 0 && ch.responses < CHANNEL_MIN)
    return {
      id: ch.id,
      label: ch.label,
      group_label: ch.group_label,
      responses: ch.responses,
      suppressed,
      // Eşik altı kanal çerçeve kırılımında açılmaz
      dimensionScores: suppressed
        ? null
        : dimensions.map((d) => ({
            id: d.id,
            // Kanal bazlı yeniden hesap bu pakette yok; genel boyut skoru değil —
            // kanalın kendi ortalaması analytics'te var. Boyut kırılımı için
            // suppressed=false iken yalnızca katılım bilgisini taşıyoruz;
            // skor null (kanal×ölçüt roll-up ayrı iş).
            perceptionScore: null,
          })),
    }
  })

  return {
    frameworkKey: fw.key,
    frameworkVersion: fw.version,
    frameworkName: fw.name,
    scale: fw.scale,
    dimensions,
    notApplicableCriteria,
    uncoveredCriteria,
    channels,
  }
}

/** Ölçüt/boyut yardımcıları — AI prompt için */
export function pickLocalized(map: Record<string, string> | undefined, lang: string): string {
  if (!map) return ''
  return map[lang] || map.tr || map.en || map.fr || Object.values(map)[0] || ''
}

export function criterionMeta(config: IdentityConfig, id: string) {
  return {
    criterion: criterionById(config.framework, id),
    dimension: dimensionOfCriterion(config.framework, id),
  }
}
