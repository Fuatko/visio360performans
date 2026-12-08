/**
 * survey_questions'ta question_code kolonu yok.
 * Bankadaki question_code, soru metni eşleşmesiyle çözülür (şema değişikliği yok).
 */

import { isPgEnabled } from '@/lib/db'
import { pgRead } from '@/lib/server/pg-read'

function normText(s: string): string {
  return String(s || '')
    .normalize('NFKC')
    .replace(/\s+/g, ' ')
    .trim()
    .toLocaleLowerCase('tr')
}

/**
 * survey_questions.id → banka question_code
 */
export async function resolveQuestionCodesByText(input: {
  organizationId: string
  questions: Array<{ id: string; text: string }>
  supabase?: any
}): Promise<Record<string, string>> {
  const orgId = String(input.organizationId || '').trim()
  const questions = input.questions || []
  if (!orgId || !questions.length) return {}

  let bank: Array<{ question_code: string | null; text_tr: string | null; text_en?: string | null; text_fr?: string | null }> = []
  if (isPgEnabled()) {
    const { data } = await pgRead<any>(
      `select question_code, text_tr, text_en, text_fr
         from survey_question_bank
        where organization_id = $1 and question_code is not null`,
      [orgId]
    )
    bank = data || []
  } else if (input.supabase) {
    const { data } = await input.supabase
      .from('survey_question_bank')
      .select('question_code, text_tr, text_en, text_fr')
      .eq('organization_id', orgId)
      .not('question_code', 'is', null)
    bank = data || []
  }

  const byText = new Map<string, string>()
  for (const b of bank) {
    const code = String(b.question_code || '').trim()
    if (!code) continue
    for (const field of [b.text_tr, b.text_en, b.text_fr]) {
      const t = normText(String(field || ''))
      if (t && !byText.has(t)) byText.set(t, code)
    }
  }

  const out: Record<string, string> = {}
  for (const q of questions) {
    const code = byText.get(normText(q.text))
    if (code) out[String(q.id)] = code
  }
  return out
}
