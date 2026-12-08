/**
 * N anketin analytics çıktısını soru düzeyinde birleştirir.
 * Aynı question_code birden fazla ankette varsa scoredAnswered ile ağırlıklandırılır.
 */

import {
  computeSurveyAnalytics,
  type QuestionAnalytics,
  type SurveyAnalytics,
  type SurveyAnswerLite,
  type SurveyQuestionLite,
} from '@/lib/server/survey-analytics'

export type SurveyCombineInput = {
  surveyId: string
  title: string
  questions: SurveyQuestionLite[]
  responses: Array<{ id: string; channel_id?: string | null }>
  answers: SurveyAnswerLite[]
  /** question_id → banka question_code */
  questionCodeById: Record<string, string>
}

function round2(n: number) {
  return Math.round(n * 100) / 100
}

function mergeQuestion(a: QuestionAnalytics, b: QuestionAnalytics): QuestionAnalytics {
  const out: QuestionAnalytics = {
    ...a,
    answered: (a.answered || 0) + (b.answered || 0),
    scoredAnswered: (a.scoredAnswered || 0) + (b.scoredAnswered || 0),
    noOpinion: (a.noOpinion || 0) + (b.noOpinion || 0),
  }

  const wa = Number(a.scoredAnswered) || 0
  const wb = Number(b.scoredAnswered) || 0
  const avgOf = (va?: number | null, vb?: number | null) => {
    const parts: Array<{ v: number; w: number }> = []
    if (typeof va === 'number' && Number.isFinite(va) && wa > 0) parts.push({ v: va, w: wa })
    if (typeof vb === 'number' && Number.isFinite(vb) && wb > 0) parts.push({ v: vb, w: wb })
    if (!parts.length) return null
    const sum = parts.reduce((s, p) => s + p.v * p.w, 0)
    const w = parts.reduce((s, p) => s + p.w, 0)
    return w > 0 ? round2(sum / w) : null
  }

  out.scoredAverage = avgOf(a.scoredAverage ?? null, b.scoredAverage ?? null)
  out.averageNormalized = avgOf(a.averageNormalized ?? null, b.averageNormalized ?? null)
  out.average = avgOf(a.average ?? null, b.average ?? null) ?? undefined

  // Dağılım birleştir
  if (a.distribution || b.distribution) {
    const map = new Map<string, number>()
    for (const d of [...(a.distribution || []), ...(b.distribution || [])]) {
      map.set(d.label, (map.get(d.label) || 0) + d.count)
    }
    const total = Array.from(map.values()).reduce((s, n) => s + n, 0) || 1
    out.distribution = Array.from(map.entries()).map(([label, count]) => ({
      label,
      count,
      pct: Math.round((count / total) * 1000) / 10,
    }))
  }

  // Açık uçlu: sayıları birleştir; metin örneklerini sınırlı tut
  if (a.texts || b.texts) {
    out.texts = [...(a.texts || []), ...(b.texts || [])].slice(0, 300)
  }

  if (a.nps || b.nps) {
    const p = (a.nps?.promoters || 0) + (b.nps?.promoters || 0)
    const pass = (a.nps?.passives || 0) + (b.nps?.passives || 0)
    const d = (a.nps?.detractors || 0) + (b.nps?.detractors || 0)
    const n = p + pass + d
    out.nps = {
      promoters: p,
      passives: pass,
      detractors: d,
      score: n ? Math.round(((p - d) / n) * 100) : 0,
    }
  }

  return out
}

/**
 * Her anket için computeSurveyAnalytics çalıştırır; question_code üzerinden birleştirir.
 * Kod yoksa surveyId::questionId anahtarı kullanılır (çakışmaz).
 */
export function combineSurveyAnalytics(inputs: SurveyCombineInput[]): {
  analytics: SurveyAnalytics
  questionCodeById: Record<string, string>
  surveyIds: string[]
  titles: string[]
} {
  const surveyIds = inputs.map((i) => i.surveyId)
  const titles = inputs.map((i) => i.title)

  type Bucket = {
    code: string
    q: QuestionAnalytics
    syntheticId: string
  }
  const byCode = new Map<string, Bucket>()
  const combinedCodeById: Record<string, string> = {}

  let responseCount = 0

  for (const input of inputs) {
    const analytics = computeSurveyAnalytics(input.questions, input.responses, input.answers)
    responseCount += analytics.responseCount

    for (const q of analytics.questions) {
      const code = String(input.questionCodeById[q.question_id] || '').trim()
      const key = code || `${input.surveyId}::${q.question_id}`
      const existing = byCode.get(key)
      if (!existing) {
        const syntheticId = `combined:${key}`
        byCode.set(key, { code, q: { ...q, question_id: syntheticId }, syntheticId })
        if (code) combinedCodeById[syntheticId] = code
      } else {
        existing.q = mergeQuestion(existing.q, q)
      }
    }
  }

  const questions = Array.from(byCode.values()).map((b) => b.q)

  // Genel ortalamalar
  let likertSum = 0
  let likertN = 0
  let scoredSum = 0
  let scoredN = 0
  const npsScores: number[] = []
  for (const q of questions) {
    if (q.question_type === 'likert' && typeof q.average === 'number') {
      const w = q.scoredAnswered || q.answered || 0
      if (w > 0) {
        likertSum += q.average * w
        likertN += w
      }
    }
    if (typeof q.scoredAverage === 'number' && (q.scoredAnswered || 0) > 0) {
      scoredSum += q.scoredAverage * (q.scoredAnswered as number)
      scoredN += q.scoredAnswered as number
    }
    if (q.nps) npsScores.push(q.nps.score)
  }

  // Kategori özeti — category alanından
  const catMap = new Map<
    string,
    { answered: number; sum: number; noOpinion: number; q: number; normSum: number; normN: number }
  >()
  for (const q of questions) {
    const name = String(q.category || '').trim()
    if (!name) continue
    const row = catMap.get(name) || { answered: 0, sum: 0, noOpinion: 0, q: 0, normSum: 0, normN: 0 }
    row.q += 1
    row.answered += q.scoredAnswered || 0
    row.noOpinion += q.noOpinion || 0
    if (typeof q.scoredAverage === 'number' && (q.scoredAnswered || 0) > 0) {
      row.sum += q.scoredAverage * (q.scoredAnswered as number)
    }
    if (typeof q.averageNormalized === 'number' && (q.scoredAnswered || 0) > 0) {
      row.normSum += q.averageNormalized * (q.scoredAnswered as number)
      row.normN += q.scoredAnswered as number
    }
    catMap.set(name, row)
  }

  const categories = Array.from(catMap.entries()).map(([name, r]) => {
    const denom = r.answered + r.noOpinion
    return {
      name,
      questionCount: r.q,
      answered: r.answered,
      average: r.answered > 0 ? round2(r.sum / r.answered) : null,
      averageNormalized: r.normN > 0 ? round2(r.normSum / r.normN) : null,
      noOpinion: r.noOpinion,
      noOpinionPct: denom > 0 ? round2((r.noOpinion / denom) * 100) : 0,
    }
  })

  const analytics: SurveyAnalytics = {
    responseCount,
    questionCount: questions.length,
    questions,
    overallLikertAverage: likertN > 0 ? round2(likertSum / likertN) : null,
    overallScoredAverage: scoredN > 0 ? round2(scoredSum / scoredN) : null,
    npsOverall: npsScores.length
      ? Math.round(npsScores.reduce((a, b) => a + b, 0) / npsScores.length)
      : null,
    categories,
  }

  return { analytics, questionCodeById: combinedCodeById, surveyIds, titles }
}
