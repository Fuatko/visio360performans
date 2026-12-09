import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { verifySession } from '@/lib/server/session'
import { rateLimitByUser } from '@/lib/server/rate-limit'
import { openaiJson } from '@/lib/server/openai'
import { computeSurveyAnalytics } from '@/lib/server/survey-analytics'
import { buildSurveyAiPrompt, buildNumericSwot, restorePseudonyms, type SurveyAiReport } from '@/lib/server/survey-ai'
import { isPgEnabled } from '@/lib/db'
import { pgRead, pgReadOne } from '@/lib/server/pg-read'
import { withActor } from '@/lib/server/secure-query'
import { buildActor } from '@/lib/server/admin-db'
import {
  combinedAnchorId,
  normalizeSurveyIds,
  payloadIsSingleSurvey,
  payloadMatchesCombinedIds,
  stripCombinedIdsMeta,
  withCombinedIdsMeta,
} from '@/lib/server/survey-ai-combined-cache'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const revalidate = 0
/** OpenAI uzun JSON yanıtı: Vercel Pro'da 60 sn'ye kadar */
export const maxDuration = 60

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

type Body = {
  survey_id?: string
  survey_ids?: string[]
  refresh?: boolean
  lang?: string
  include_open_text?: boolean
}

function parseIdsFromRequest(req: NextRequest, body?: Body): string[] {
  const url = new URL(req.url)
  const fromQuery = [
    ...String(url.searchParams.get('ids') || '')
      .split(',')
      .map((x) => x.trim()),
    String(url.searchParams.get('survey_id') || '').trim(),
  ]
  const fromBody = [
    ...(Array.isArray(body?.survey_ids) ? body!.survey_ids! : []),
    body?.survey_id ? String(body.survey_id) : '',
  ]
  return normalizeSurveyIds([...fromQuery, ...fromBody])
}

async function loadSummaryCache(supabase: any, ids: string[]) {
  const anchor = combinedAnchorId(ids)
  if (!anchor) return null
  const combined = ids.length > 1

  if (isPgEnabled()) {
    if (combined) {
      const { data: rows } = await pgRead(
        `select payload, model, response_count, created_at from survey_ai_analyses
           where survey_id = $1 and kind = 'summary'
           order by created_at desc limit 30`,
        [anchor]
      )
      const hit = (rows || []).find((r: any) => payloadMatchesCombinedIds(r.payload, ids))
      return hit || null
    }
    const { data } = await pgReadOne(
      `select payload, model, response_count, created_at from survey_ai_analyses
         where survey_id = $1 and kind = 'summary'
           and not (payload ? '__combined_ids')
         order by created_at desc limit 1`,
      [anchor]
    )
    return data
  }

  const { data: rows } = await supabase
    .from('survey_ai_analyses')
    .select('payload, model, response_count, created_at')
    .eq('survey_id', anchor)
    .eq('kind', 'summary')
    .order('created_at', { ascending: false })
    .limit(30)
  const list = (rows || []) as any[]
  if (combined) return list.find((r) => payloadMatchesCombinedIds(r.payload, ids)) || null
  return list.find((r) => payloadIsSingleSurvey(r.payload)) || null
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

async function loadSurveyBundle(supabase: any, surveyId: string) {
  const { data: questions } = isPgEnabled()
    ? await pgRead(
        `select id, question_type, text, text_en, text_fr, options, scale_min, scale_max, sort_order
           from survey_questions where survey_id = $1 order by sort_order asc`,
        [surveyId]
      )
    : await supabase
        .from('survey_questions')
        .select('id, question_type, text, text_en, text_fr, options, scale_min, scale_max, sort_order')
        .eq('survey_id', surveyId)
        .order('sort_order', { ascending: true })
  const { data: responses } = isPgEnabled()
    ? await pgRead('select id from survey_responses where survey_id = $1', [surveyId])
    : await supabase.from('survey_responses').select('id').eq('survey_id', surveyId)
  const responseIds = (responses || []).map((r: any) => r.id)

  let answers: any[] = []
  const chunkSize = 500
  for (let i = 0; i < responseIds.length; i += chunkSize) {
    const chunk = responseIds.slice(i, i + chunkSize)
    const { data } = isPgEnabled()
      ? await pgRead(
          'select question_id, value_num, value_text, value_json from survey_answers where response_id = any($1)',
          [chunk]
        )
      : await supabase
          .from('survey_answers')
          .select('question_id, value_num, value_text, value_json')
          .in('response_id', chunk)
    if (data) answers = answers.concat(data)
  }

  return { questions: questions || [], responses: responses || [], answers }
}

function cachedResponse(cached: any) {
  const report = stripCombinedIdsMeta(cached?.payload as any)
  return {
    success: true,
    cached: cached
      ? {
          report,
          model: cached.model,
          response_count: cached.response_count,
          created_at: cached.created_at,
        }
      : null,
  }
}

// GET: önbellekteki son analizi döner (varsa) — tek veya birleşik
export async function GET(req: NextRequest) {
  const s = sessionFromReq(req)
  if (!s || (s.role !== 'super_admin' && s.role !== 'org_admin')) {
    return NextResponse.json({ success: false, error: 'Yetkisiz' }, { status: 401 })
  }
  const supabase = getSupabaseAdmin()
  if (!supabase) return NextResponse.json({ success: false, error: 'Yapılandırma eksik' }, { status: 503 })

  const ids = parseIdsFromRequest(req)
  if (!ids.length) return NextResponse.json({ success: false, error: 'survey_id gerekli' }, { status: 400 })

  for (const id of ids) {
    const guard = await authorizeSurvey(supabase, id, s)
    if (!guard.ok) return guard.res
  }

  const cached = await loadSummaryCache(supabase, ids)
  return NextResponse.json(cachedResponse(cached))
}

// POST: yeni analiz üretir (OpenAI) ve önbelleğe yazar — tek veya birleşik
export async function POST(req: NextRequest) {
  const s = sessionFromReq(req)
  if (!s || (s.role !== 'super_admin' && s.role !== 'org_admin')) {
    return NextResponse.json({ success: false, error: 'Yetkisiz' }, { status: 401 })
  }

  const rl = await rateLimitByUser(req, 'admin:surveys:ai', String(s.uid || ''), 12, 60 * 1000)
  if (rl.blocked) return NextResponse.json({ success: false, error: 'Çok fazla istek yapıldı' }, { status: 429, headers: rl.headers })

  const supabase = getSupabaseAdmin()
  if (!supabase) return NextResponse.json({ success: false, error: 'Yapılandırma eksik' }, { status: 503 })

  const body = (await req.json().catch(() => ({}))) as Body
  const ids = parseIdsFromRequest(req, body)
  if (!ids.length) return NextResponse.json({ success: false, error: 'survey_id gerekli' }, { status: 400 })
  const lang = (['tr', 'en', 'fr'].includes(String(body.lang)) ? body.lang : 'tr') as 'tr' | 'en' | 'fr'
  const refresh = body.refresh === true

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

  // Önbellek (refresh yoksa) — tek ve birleşik
  if (!refresh) {
    const cached = await loadSummaryCache(supabase, ids)
    if (cached) {
      const report = stripCombinedIdsMeta(cached.payload as any)
      return NextResponse.json({
        success: true,
        from_cache: true,
        report,
        model: cached.model,
        response_count: cached.response_count,
        cached_at: cached.created_at,
      })
    }
  }

  let analytics
  let surveyTitle = surveys.map((sv) => sv.title).join(' + ')

  if (ids.length === 1) {
    const bundle = await loadSurveyBundle(supabase, ids[0])
    if (!bundle.responses.length) {
      return NextResponse.json({ success: false, error: 'no_responses', message: 'Analiz için en az bir yanıt gerekli.' }, { status: 400 })
    }
    analytics = computeSurveyAnalytics(bundle.questions as any, bundle.responses as any, bundle.answers)
  } else {
    const { combineSurveyAnalytics } = await import('@/lib/server/survey-combine')
    const inputs = []
    for (const sv of surveys) {
      const bundle = await loadSurveyBundle(supabase, sv.id)
      inputs.push({
        surveyId: sv.id,
        title: sv.title,
        questions: bundle.questions as any,
        responses: bundle.responses as any,
        answers: bundle.answers,
        questionCodeById: {},
      })
    }
    const combined = combineSurveyAnalytics(inputs)
    analytics = combined.analytics
    surveyTitle = combined.titles.join(' + ')
    if (!analytics.responseCount) {
      return NextResponse.json({ success: false, error: 'no_responses', message: 'Analiz için en az bir yanıt gerekli.' }, { status: 400 })
    }
  }

  const includeOpenText = body.include_open_text === true
  const { system, user, pseudonyms } = buildSurveyAiPrompt({
    surveyTitle,
    analytics,
    lang,
    includeOpenText,
  })

  const ai = await openaiJson<SurveyAiReport>({ system, user, max_tokens: 2200, temperature: 0.3, timeoutMs: 55000 })

  if (!ai.ok) {
    const fallbackSwot = buildNumericSwot(analytics)
    return NextResponse.json(
      { success: false, error: ai.error, detail: ai.detail, fallback: { swot: fallbackSwot } },
      { status: ai.status || 502 }
    )
  }

  const report = restorePseudonyms(ai.data, pseudonyms)
  if (!report.swot || (!report.swot.strengths?.length && !report.swot.weaknesses?.length)) {
    report.swot = buildNumericSwot(analytics)
  }

  const anchor = combinedAnchorId(ids)!
  const payloadToStore =
    ids.length > 1 ? withCombinedIdsMeta(report as any, ids) : (report as any)

  if (isPgEnabled()) {
    await withActor(buildActor(s), async (c) => {
      await c.query(
        `insert into survey_ai_analyses (survey_id, kind, payload, model, response_count)
           values ($1, $2, $3::jsonb, $4, $5)`,
        [anchor, 'summary', JSON.stringify(payloadToStore), ai.model, analytics.responseCount]
      )
    })
  } else {
    await supabase.from('survey_ai_analyses').insert({
      survey_id: anchor,
      kind: 'summary',
      payload: payloadToStore as any,
      model: ai.model,
      response_count: analytics.responseCount,
    })
  }

  return NextResponse.json({ success: true, from_cache: false, report, model: ai.model, response_count: analytics.responseCount })
}
