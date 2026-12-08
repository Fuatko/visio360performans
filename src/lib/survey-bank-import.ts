import * as XLSX from 'xlsx'

export type BankOption = {
  label: string
  score: number | null
  label_en?: string | null
  label_fr?: string | null
}

export type BankQuestionType = 'single' | 'text'

export type BankQuestionDraft = {
  question_code: string | null
  sub_theme: string | null
  text_tr: string
  text_en?: string | null
  text_fr?: string | null
  respondent_note: string | null
  question_type: BankQuestionType
  options: BankOption[]
}

export type BankAudience = 'ogrenci' | 'veli' | 'personel' | 'genel'

export type BankSheetParse = {
  sheet: string
  mainThemeGuess: string
  audienceGuess: BankAudience
  questions: BankQuestionDraft[]
  errors: string[]
  warnings: string[]
}

type ColLang = 'tr' | 'en' | 'fr'

/** Başlık karşılaştırması için sadeleştirme (küçük harf, TR aksanları). */
function norm(v: unknown): string {
  return String(v ?? '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/ı/g, 'i')
    .replace(/İ/g, 'i')
    .replace(/ş/g, 's')
    .replace(/ğ/g, 'g')
    .replace(/ü/g, 'u')
    .replace(/ö/g, 'o')
    .replace(/ç/g, 'c')
}

/**
 * Başlıktaki dil önekini ayırır.
 * "FR Seçenek 1 — Düzey 1" → { lang: 'fr', rest: 'secenek 1 — duzey 1' }
 * Öneksiz → Türkçe.
 */
function splitLangHeader(header: string): { lang: ColLang; rest: string } {
  const h = norm(header)
  if (h.startsWith('fr ')) return { lang: 'fr', rest: h.slice(3).trim() }
  if (h.startsWith('en ')) return { lang: 'en', rest: h.slice(3).trim() }
  return { lang: 'tr', rest: h }
}

/**
 * Seçenek başlığından düzey anahtarı.
 * "secenek 5 — duzey 5" → "level:5"
 * "secenek 11 — puan disi" → "none"
 * Eşleşme hücre sırasına değil bu anahtara göre yapılır.
 */
function optionLevelKey(restNorm: string): string | null {
  if (!restNorm.startsWith('secenek')) return null
  if (restNorm.includes('puan disi') || restNorm.includes('puansiz')) return 'none'
  const m = restNorm.match(/duzey\s*(\d+)/)
  if (m) return `level:${m[1]}`
  const m2 = restNorm.match(/secenek\s*(\d+)/)
  return m2 ? `level:${m2[1]}` : null
}

/**
 * Seçenek başlığından puan çıkarır — yalnız Türkçe başlık için.
 * "Seçenek 5 — Düzey 5" → 5 | "Seçenek 10 — Puan dışı" → null
 */
function scoreFromHeaderRest(restNorm: string): number | null {
  if (restNorm.includes('puan disi') || restNorm.includes('puansiz')) return null
  const m = restNorm.match(/duzey\s*(\d+)/)
  if (m) return Number(m[1])
  const m2 = restNorm.match(/secenek\s*(\d+)/)
  return m2 ? Number(m2[1]) : null
}

/**
 * "Soru türü" sütununu okur. Açık uçlu sorularda seçenek yoktur ve
 * seçenek şartı aranmaz — bu cevaplar yapay zekâ metin analizini besler.
 */
function mapQuestionType(raw: unknown): BankQuestionType {
  const s = norm(raw)
  if (!s) return 'single'
  if (
    s.includes('uzun yanit') ||
    s.includes('acik uclu') ||
    s.includes('serbest') ||
    s.includes('metin') ||
    s.includes('text') ||
    s.includes('libre')
  ) {
    return 'text'
  }
  return 'single'
}

function guessAudience(sheetName: string): BankAudience {
  const s = norm(sheetName)
  if (s.includes('veli')) return 'veli'
  if (s.includes('personel') || s.includes('ogretmen') || s.includes('calisan')) return 'personel'
  if (s.includes('ogrenci') || s.includes('anket sorulari')) return 'ogrenci'
  return 'genel'
}

function emptyToNull(v: string): string | null {
  const t = v.trim()
  return t ? t : null
}

/** Bir sayfayı ayrıştırır. Başlık satırı "Soru kodu" içeren ilk satırdır. */
function parseSheet(ws: XLSX.WorkSheet, sheetName: string): BankSheetParse {
  const rows = XLSX.utils.sheet_to_json<unknown[]>(ws, { header: 1, blankrows: false, defval: null })
  const out: BankSheetParse = {
    sheet: sheetName,
    mainThemeGuess: '',
    audienceGuess: guessAudience(sheetName),
    questions: [],
    errors: [],
    warnings: [],
  }

  const headerIdx = rows.findIndex((r) => (r || []).some((c) => norm(c) === 'soru kodu'))
  if (headerIdx < 0) {
    out.errors.push(`"${sheetName}": "Soru kodu" başlığı bulunamadı, sayfa atlandı.`)
    return out
  }

  // Ana tema tahmini: başlık satırının üstündeki ilk dolu hücre.
  for (let i = 0; i < headerIdx; i++) {
    const first = (rows[i] || []).find((c) => String(c ?? '').trim())
    if (first) {
      out.mainThemeGuess = String(first).trim()
      break
    }
  }

  const header = (rows[headerIdx] || []).map((c) => String(c ?? ''))
  const split = header.map((h) => splitLangHeader(h))

  // Türkçe (öneksiz) sütunlar
  const findTrCol = (...names: string[]) =>
    split.findIndex((s) => s.lang === 'tr' && names.some((n) => s.rest === n || s.rest.startsWith(n)))

  const cCode = findTrCol('soru kodu')
  const cSub = findTrCol('alt tema', 'alt konu')
  const cTextExact = split.findIndex((s) => s.lang === 'tr' && s.rest === 'soru')
  const cText =
    cTextExact >= 0
      ? cTextExact
      : split.findIndex((s, i) => s.lang === 'tr' && i !== cCode && s.rest.startsWith('soru'))
  const cWho = findTrCol('kim yanitlayacak')
  const cType = findTrCol('soru turu', 'soru tipi')

  const trOptCols = split
    .map((s, i) => ({ i, key: optionLevelKey(s.rest), score: scoreFromHeaderRest(s.rest) }))
    .filter((x) => split[x.i].lang === 'tr' && x.key != null) as Array<{
    i: number
    key: string
    score: number | null
  }>

  // FR/EN metin ve seçenek sütunları (önek atılmış rest üzerinden)
  const cTextFr = split.findIndex((s) => s.lang === 'fr' && (s.rest === 'soru' || s.rest.startsWith('soru')))
  const cTextEn = split.findIndex((s) => s.lang === 'en' && (s.rest === 'soru' || s.rest.startsWith('soru')))

  const frOptByKey = new Map<string, number>()
  const enOptByKey = new Map<string, number>()
  split.forEach((s, i) => {
    const key = optionLevelKey(s.rest)
    if (!key) return
    if (s.lang === 'fr') frOptByKey.set(key, i)
    if (s.lang === 'en') enOptByKey.set(key, i)
  })

  if (cText < 0) {
    out.errors.push(`"${sheetName}": "Soru" sütunu bulunamadı, sayfa atlandı.`)
    return out
  }
  if (!trOptCols.length) {
    out.errors.push(`"${sheetName}": "Seçenek" sütunu bulunamadı, sayfa atlandı.`)
    return out
  }

  for (let r = headerIdx + 1; r < rows.length; r++) {
    const row = rows[r] || []
    const text = String(row[cText] ?? '').trim()
    if (!text) continue

    const options: BankOption[] = []
    for (const oc of trOptCols) {
      const label = String(row[oc.i] ?? '').trim()
      if (!label) continue
      const opt: BankOption = { label, score: oc.score }
      const frIdx = frOptByKey.get(oc.key)
      const enIdx = enOptByKey.get(oc.key)
      // Boş dil → null (gösterimde düşme; veride uydurma yok)
      opt.label_fr = frIdx != null ? emptyToNull(String(row[frIdx] ?? '')) : null
      opt.label_en = enIdx != null ? emptyToNull(String(row[enIdx] ?? '')) : null
      options.push(opt)
    }

    // Soru türü sütunu yoksa: seçenek varsa seçmeli, yoksa açık uçlu say.
    const declared = cType >= 0 ? mapQuestionType(row[cType]) : options.length >= 2 ? 'single' : 'text'
    const qType: BankQuestionType = declared

    if (qType === 'single' && options.length < 2) {
      out.warnings.push(`${r + 1}. satır: seçmeli soruda ikiden az seçenek var, atlandı.`)
      continue
    }

    const textFr = cTextFr >= 0 ? emptyToNull(String(row[cTextFr] ?? '')) : null
    const textEn = cTextEn >= 0 ? emptyToNull(String(row[cTextEn] ?? '')) : null

    out.questions.push({
      question_code: cCode >= 0 ? String(row[cCode] ?? '').trim() || null : null,
      sub_theme: cSub >= 0 ? String(row[cSub] ?? '').trim() || null : null,
      text_tr: text,
      text_en: textEn,
      text_fr: textFr,
      respondent_note: cWho >= 0 ? String(row[cWho] ?? '').trim() || null : null,
      question_type: qType,
      // Açık uçlu soruda seçenek saklanmaz.
      options: qType === 'text' ? [] : options,
    })
  }

  if (!out.questions.length) out.warnings.push(`"${sheetName}": okunabilir soru bulunamadı.`)
  return out
}

/** Çalışma kitabındaki her sayfayı ayrı ayrı ayrıştırır. */
export function parseSurveyBankWorkbook(buf: ArrayBuffer): BankSheetParse[] {
  const wb = XLSX.read(buf, { type: 'array' })
  return wb.SheetNames.map((name) => parseSheet(wb.Sheets[name], name)).filter(
    (s) => s.questions.length > 0 || s.errors.length > 0
  )
}
