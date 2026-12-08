/**
 * Kimlik çerçevesi dilinde AI okuması.
 * Prompt'a yalnız aggregate roll-up + çerçeve metinleri gider.
 * Ham cevap / serbest metin / kişi verisi yok.
 */

import type { IdentityConfig } from '@/lib/identity-framework'
import {
  pickLocalized,
  type IdentityRollup,
  type IdentityCriterionRollup,
} from '@/lib/server/identity-rollup'

export type IdentityAiMeasure = { criterionId: string; criterionName: string; actions: [string, string] }

export type IdentityAiReport = {
  executiveSummary: string
  swot: {
    strengths: Array<{ name: string; detail?: string; score?: number }>
    weaknesses: Array<{ name: string; detail?: string; score?: number }>
    opportunities: Array<{ name: string; detail?: string; score?: number }>
    threats: Array<{ name: string; detail?: string; score?: number }>
  }
  strongestCriteria: Array<{ id: string; name: string; perceptionScore: number }>
  weakestCriteria: Array<{ id: string; name: string; perceptionScore: number }>
  reinforce: IdentityAiMeasure[]
  uncoveredNote: string
}

function summarizeRollup(rollup: IdentityRollup, config: IdentityConfig, lang: string): string {
  const lines: string[] = []
  const fwName = pickLocalized(rollup.frameworkName, lang)
  lines.push(`Çerçeve: ${fwName} (${rollup.frameworkKey} ${rollup.frameworkVersion})`)
  lines.push(`Ölçek: ${rollup.scale.min}–${rollup.scale.max}`)
  lines.push('')
  lines.push('BOYUT / ÖLÇÜT ALGİ PUANLARI (topluluk algısı; öz-değerlendirme değil):')

  for (const d of rollup.dimensions) {
    const dName = pickLocalized(d.name, lang)
    lines.push(
      `• Boyut ${d.id} "${dName}": perceptionScore=${d.perceptionScore ?? 'null'} covered=${d.covered} fikrim-yok=%${d.noOpinionPct}`
    )
    for (const c of d.criteria) {
      const cName = pickLocalized(c.name, lang)
      const desc = pickLocalized(c.desc, lang)
      if (!c.covered) {
        lines.push(
          `  - Ölçüt ${c.id} "${cName}": VERİ YOK (anket bu ölçütü ölçmüyor). Bu ölçüt hakkında YORUM ÜRETME.`
        )
        continue
      }
      lines.push(
        `  - Ölçüt ${c.id} "${cName}": perceptionScore=${c.perceptionScore} raw=${c.perceptionScoreRaw} n=${c.scoredAnswered} fikrim-yok=%${c.noOpinionPct}`
      )
      if (desc) lines.push(`    Açıklama: ${desc}`)
    }
  }

  if (rollup.uncoveredCriteria.length) {
    lines.push('')
    lines.push('KAPSANMAYAN ÖLÇÜTLER (yorum yok):')
    for (const u of rollup.uncoveredCriteria) {
      lines.push(`• ${u.id} "${pickLocalized(u.name, lang)}" (boyut ${u.dimensionId})`)
    }
  }

  // applicable:false ölçütler prompt'a GİRMEZ
  void config
  return lines.join('\n')
}

/** Deterministik yedek: AI yoksa skorlardan basit SWOT. */
export function buildIdentityNumericSwot(rollup: IdentityRollup, lang: string) {
  const scored: Array<{ id: string; name: string; score: number }> = []
  for (const d of rollup.dimensions) {
    for (const c of d.criteria) {
      if (!c.covered || c.perceptionScore == null) continue
      scored.push({
        id: c.id,
        name: `${c.id} ${pickLocalized(c.name, lang)}`,
        score: c.perceptionScore,
      })
    }
  }
  scored.sort((a, b) => b.score - a.score)
  const mid = (rollup.scale.min + rollup.scale.max) / 2
  const high = rollup.scale.min + (rollup.scale.max - rollup.scale.min) * 0.7
  const strengths = scored.filter((s) => s.score >= high).slice(0, 5)
  const weaknesses = scored.filter((s) => s.score < mid).slice(-5).reverse()
  const opportunities = scored.filter((s) => s.score >= mid && s.score < high).slice(0, 5)
  return {
    strengths: strengths.map((s) => ({ name: s.name, score: s.score })),
    weaknesses: weaknesses.map((s) => ({ name: s.name, score: s.score })),
    opportunities: opportunities.map((s) => ({ name: s.name, score: s.score })),
    threats: [],
  }
}

export function pickExtremeCriteria(rollup: IdentityRollup, lang: string) {
  const scored: IdentityCriterionRollup[] = []
  for (const d of rollup.dimensions) {
    for (const c of d.criteria) {
      if (c.covered && c.perceptionScore != null) scored.push(c)
    }
  }
  const byScore = [...scored].sort((a, b) => (b.perceptionScore || 0) - (a.perceptionScore || 0))
  const strongest = byScore.slice(0, 3).map((c) => ({
    id: c.id,
    name: pickLocalized(c.name, lang),
    perceptionScore: c.perceptionScore as number,
  }))
  const weakest = byScore
    .slice()
    .reverse()
    .slice(0, 3)
    .map((c) => ({
      id: c.id,
      name: pickLocalized(c.name, lang),
      perceptionScore: c.perceptionScore as number,
    }))
  return { strongest, weakest }
}

export function buildIdentityAiPrompt(input: {
  surveyTitle: string
  rollup: IdentityRollup
  config: IdentityConfig
  lang: 'tr' | 'en' | 'fr'
}): { system: string; user: string } {
  const { surveyTitle, rollup, config, lang } = input
  const langName = lang === 'en' ? 'English' : lang === 'fr' ? 'French' : 'Turkish'
  const summary = summarizeRollup(rollup, config, lang)

  const system = [
    'You are an educational identity-framework analyst.',
    'You interpret survey perception scores through the institution identity framework language.',
    `Write ALL human-readable text strictly in ${langName}.`,
    'Base every statement ONLY on the provided aggregates — never invent numbers.',
    'Do NOT comment on criteria marked VERİ YOK / uncovered.',
    'perceptionScore is community perception, NOT the institution self-assessment.',
    'Return STRICT JSON matching the requested schema. No markdown, no extra keys.',
  ].join(' ')

  const schema = `{
  "executiveSummary": "string (3-5 sentences in framework language)",
  "swot": {
    "strengths": [{"name":"string","detail":"string","score":number}],
    "weaknesses": [{"name":"string","detail":"string","score":number}],
    "opportunities": [{"name":"string","detail":"string","score":number}],
    "threats": [{"name":"string","detail":"string","score":number}]
  },
  "strongestCriteria": [{"id":"string","name":"string","perceptionScore":number}],
  "weakestCriteria": [{"id":"string","name":"string","perceptionScore":number}],
  "reinforce": [
    {
      "criterionId":"string",
      "criterionName":"string",
      "actions":["concrete measure 1","concrete measure 2"]
    }
  ],
  "uncoveredNote": "string (brief note that uncovered criteria are not judged)"
}`

  const user = [
    `Anket / birleşik başlık: "${surveyTitle}"`,
    '',
    'ÇERÇEVE ROLL-UP VERİSİ:',
    summary,
    '',
    'Yukarıdaki veriye dayanarak aşağıdaki JSON şemasını doldur:',
    schema,
    '',
    'Kurallar:',
    '- SWOT her kategoride 2-5 madde; yalnız covered ölçütlerden.',
    '- strongestCriteria ve weakestCriteria en fazla 3; perceptionScore alanını kullan.',
    '- reinforce tam 2 ölçüt; her biri için tam 2 somut tedbir (actions).',
    '- "Fikrim yok" oranı yüksekse bunu düşük puanla karıştırma; bilinirlik/uygulama boşluğu olarak yaz.',
    '- applicable:false ölçütler veriye hiç girmedi; onları anma.',
  ].join('\n')

  return { system, user }
}
