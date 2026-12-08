import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { verifySession } from '@/lib/server/session'
import { rateLimitByUser } from '@/lib/server/rate-limit'
import { computeSurveyAnalytics, type SurveyQuestionLite } from '@/lib/server/survey-analytics'
import { combineSurveyAnalytics } from '@/lib/server/survey-combine'
import { readIdentityConfig } from '@/lib/identity-framework'
import { computeIdentityRollup } from '@/lib/server/identity-rollup'
import { resolveQuestionCodesByText } from '@/lib/server/identity-question-codes'
import { isPgEnabled } from '@/lib/db'
import { pgRead, pgReadOne } from '@/lib/server/pg-read'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

function getSupabaseAdmin() {
  const supabaseUrl = (process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || '').trim().replace(/\/$/, '')
  const service = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim()
  if (!supabaseUrl || !service) return null
  return createClient(supabaseUrl, service)
}

function sessionFromReq(req: NextRequest) {
  const token = req.cookies.get('visio360_session')?.value
  return verifySession(token)
}

async function authorizeSurvey(supabase: any, surveyId: string, s: any) {
  const { data: survey } = isPgEnabled()
    ? await pgReadOne<{ id: string; organization_id: string; title: string }>(
        'select id, organization_id, title from surveys where id = $1 limit 1',
        [surveyId]
      )
    : await supabase.from('surveys').select('id, organization_id, title').eq('id', surveyId).maybeSingle()
  if (!survey) return { ok: false as const, res: NextResponse.json({ success: false, error: 'Anket bulunamadı' }, { status: 404 }) }
  if (s.role === 'org_admin' && String(survey.organization_id || '') !== String(s.org_id || '')) {
    return { ok: false as const, res: NextResponse.json({ success: false, error: 'Yetkisiz' }, { status: 403 }) }
  }
  return { ok: true as const, survey }
}

async function loadBundle(supabase: any, surveyId: string) {
  const { data: questions } = isPgEnabled()
    ? await pgRead<SurveyQuestionLite>(
        `select id, question_type, text, text_en, text_fr, options, scale_min, scale_max, sort_order, category
           from survey_questions where survey_id = $1 order by sort_order asc`,
        [surveyId]
      )
    : await supabase
        .from('survey_questions')
        .select('id, question_type, text, text_en, text_fr, options, scale_min, scale_max, sort_order, category')
        .eq('survey_id', surveyId)
        .order('sort_order', { ascending: true })

  let responses: any[] | null = null
  if (isPgEnabled()) {
    try {
      const r = await pgRead<any>('select id, submitted_at, channel_id from survey_responses where survey_id = $1', [surveyId])
      if (r.error) throw r.error
      responses = r.data
    } catch {
      const r = await pgRead<any>('select id, submitted_at from survey_responses where survey_id = $1', [surveyId])
      responses = r.data
    }
  } else {
    const r = await supabase.from('survey_responses').select('id, submitted_at').eq('survey_id', surveyId)
    responses = r.data as any[]
  }

  const responseIds = (responses || []).map((r: any) => r.id)
  let answers: any[] = []
  for (let i = 0; i < responseIds.length; i += 500) {
    const chunk = responseIds.slice(i, i + 500)
    const { data } = isPgEnabled()
      ? await pgRead(
          'select response_id, question_id, value_num, value_text, value_json from survey_answers where response_id = any($1::uuid[])',
          [chunk]
        )
      : await supabase
          .from('survey_answers')
          .select('response_id, question_id, value_num, value_text, value_json')
          .in('response_id', chunk)
    if (data) answers = answers.concat(data)
  }
  return { questions: questions || [], responses: responses || [], answers }
}

export async function GET(req: NextRequest) {
  const s = sessionFromReq(req)
  if (!s || (s.role !== 'super_admin' && s.role !== 'org_admin')) {
    return NextResponse.json({ success: false, error: 'Yetkisiz' }, { status: 401 })
  }

  const rl = await rateLimitByUser(req, 'admin:surveys:analytics:combined', String(s.uid || ''), 40, 60 * 1000)
  if (rl.blocked) {
    return NextResponse.json({ success: false, error: 'Çok fazla istek yapıldı' }, { status: 429, headers: rl.headers })
  }

  const supabase = getSupabaseAdmin()
  if (!supabase) return NextResponse.json({ success: false, error: 'Yapılandırma eksik' }, { status: 503 })

  const ids = String(new URL(req.url).searchParams.get('ids') || '')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean)
  if (ids.length < 1) {
    return NextResponse.json({ success: false, error: 'ids gerekli' }, { status: 400 })
  }
  if (ids.length > 20) {
    return NextResponse.json({ success: false, error: 'En fazla 20 anket' }, { status: 400 })
  }

  const surveys: Array<{ id: string; organization_id: string; title: string }> = []
  for (const id of ids) {
    const guard = await authorizeSurvey(supabase, id, s)
    if (!guard.ok) return guard.res
    surveys.push(guard.survey as any)
  }
  const orgIds = Array.from(new Set(surveys.map((sv) => String(sv.organization_id))))
  if (orgIds.length !== 1) {
    return NextResponse.json({ success: false, error: 'Anketler aynı kuruma ait olmalı' }, { status: 400 })
  }
  const orgId = orgIds[0]

  const inputs = []
  for (const sv of surveys) {
    const bundle = await loadBundle(supabase, sv.id)
    const codes = await resolveQuestionCodesByText({
      organizationId: orgId,
      questions: (bundle.questions as any[]).map((q) => ({ id: String(q.id), text: String(q.text || '') })),
      supabase,
    })
    inputs.push({
      surveyId: sv.id,
      title: sv.title,
      questions: bundle.questions as any,
      responses: bundle.responses as any,
      answers: bundle.answers,
      questionCodeById: codes,
    })
  }

  const combined = combineSurveyAnalytics(inputs)

  let identity = null as null | ReturnType<typeof computeIdentityRollup>
  const { data: org } = isPgEnabled()
    ? await pgReadOne<{ settings: unknown }>('select settings from organizations where id = $1 limit 1', [orgId])
    : await supabase.from('organizations').select('settings').eq('id', orgId).maybeSingle()
  const config = readIdentityConfig(org?.settings)
  if (config) {
    identity = computeIdentityRollup(combined.analytics, config, combined.questionCodeById)
  }

  // Tek anket için de tutarlılık: per-survey overall (isteğe bağlı özet)
  const perSurvey = inputs.map((inp) => {
    const a = computeSurveyAnalytics(inp.questions, inp.responses, inp.answers)
    return {
      id: inp.surveyId,
      title: inp.title,
      responseCount: a.responseCount,
      questionCount: a.questionCount,
      overallScoredAverage: a.overallScoredAverage,
    }
  })

  return NextResponse.json({
    success: true,
    survey_ids: combined.surveyIds,
    titles: combined.titles,
    analytics: combined.analytics,
    identity,
    per_survey: perSurvey,
  })
}
