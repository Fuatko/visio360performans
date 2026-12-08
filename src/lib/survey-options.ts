export type SurveyOption = {
  label: string
  score: number | null
  label_en?: string | null
  label_fr?: string | null
}

export type SurveyOptionLang = 'tr' | 'en' | 'fr'

/**
 * Anket seçenekleri iki biçimde saklanabilir:
 *   eski  → ["Seçenek A", "Seçenek B"]
 *   yeni  → [{ label: "Seçenek A", score: 1 }, { label: "Fikrim yok", score: null }]
 * Üçüncü (çok dilli) biçim: label_en / label_fr opsiyonel.
 * Okuyan her yer eski biçimleri tanımalı; eski anketler bozulmamalı.
 */
export function readSurveyOptions(raw: unknown): SurveyOption[] {
  const arr: unknown[] = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && Array.isArray((raw as { options?: unknown[] }).options)
      ? ((raw as { options: unknown[] }).options as unknown[])
      : []

  const out: SurveyOption[] = []
  for (const x of arr) {
    if (x && typeof x === 'object' && !Array.isArray(x)) {
      const o = x as {
        label?: unknown
        text?: unknown
        score?: unknown
        label_en?: unknown
        label_fr?: unknown
      }
      const label = String(o.label ?? o.text ?? '').trim()
      if (!label) continue
      const score = typeof o.score === 'number' && Number.isFinite(o.score) ? o.score : null
      const row: SurveyOption = { label, score }
      if (o.label_en != null && String(o.label_en).trim()) row.label_en = String(o.label_en).trim()
      else if (o.label_en === null) row.label_en = null
      if (o.label_fr != null && String(o.label_fr).trim()) row.label_fr = String(o.label_fr).trim()
      else if (o.label_fr === null) row.label_fr = null
      out.push(row)
      continue
    }
    const label = String(x ?? '').trim()
    if (label) out.push({ label, score: null })
  }
  return out
}

/** İstenen dil boşsa kanonik Türkçe `label`'a düşer. */
export function pickOptionLabel(o: SurveyOption, lang: SurveyOptionLang = 'tr'): string {
  if (lang === 'en') {
    const v = o.label_en != null ? String(o.label_en).trim() : ''
    return v || o.label
  }
  if (lang === 'fr') {
    const v = o.label_fr != null ? String(o.label_fr).trim() : ''
    return v || o.label
  }
  return o.label
}

/**
 * Yalnız etiketler — katılımcı ekranı ve dağılım tabloları için.
 * `lang` verilmezse bugünkü davranış (kanonik Türkçe).
 */
export function surveyOptionLabels(raw: unknown, lang?: SurveyOptionLang): string[] {
  const opts = readSurveyOptions(raw)
  if (!lang || lang === 'tr') return opts.map((o) => o.label)
  return opts.map((o) => pickOptionLabel(o, lang))
}

/** En az bir seçenekte puan varsa true. */
export function hasScoredOptions(raw: unknown): boolean {
  return readSurveyOptions(raw).some((o) => typeof o.score === 'number')
}
