import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { verifySession } from '@/lib/server/session'
import { rateLimitByUser } from '@/lib/server/rate-limit'
import { openaiJson } from '@/lib/server/openai'
import { computeSurveyAnalytics, CHANNEL_MIN, type SurveyQuestionLite } from '@/lib/server/survey-analytics'
import { readIdentityConfig } from '@/lib/identity-framework'
import { computeIdentityRollup } from '@/lib/server/identity-rollup'
import {
  buildIdentityAiPrompt,
  buildIdentityNumericSwot,
  pickExtremeCriteria,
  type IdentityAiReport,
} from '@/lib/server/identity-ai'
import { resolveQuestionCodesByText } from '@/lib/server/identity-question-codes'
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
  lang?: string
  /** true → önbelleği yok say, yeni AI üret. false/eksik → tek ankette kayıtlı identity varsa onu dön. */
  refresh?: boolean
}

async function loadIdentityCache(supabase: any, ids: string[]) {
  const normalized = normalizeSurveyIds(ids)
  const anchor = combinedAnchorId(normalized)
  if (!anchor) return null
  const combined = normalized.length > 1

  if (isPgEnabled()) {
    if (combined) {
      const { data: rows } = await pgRead(
        `select payload, model, response_count, created_at from survey_ai_analyses
           where survey_id = $1 and kind = 'identity'
           order by created_at desc limit 30`,
        [anchor]
      )
      return (rows || []).find((r: any) => payloadMatchesCombinedIds(r.payload, normalized)) || null
    }
    const { data } = await pgReadOne(
      `select payload, model, response_count, created_at from survey_ai_analyses
         where survey_id = $1 and kind = 'identity'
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
    .eq('kind', 'identity')
    .order('created_at', { ascending: false })
    .limit(30)
  const list = (rows || []) as any[]
  if (combined) return list.find((r) => payloadMatchesCombinedIds(r.payload, normalized)) || null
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

async function loadOrgSettings(supabase: any, orgId: string) {
  const { data } = isPgEnabled()
    ? await pgReadOne<{ settings: unknown }>('select settings from organizations where id = $1 limit 1', [orgId])
    : await supabase.from('organizations').select('settings').eq('id', orgId).maybeSingle()
  return data?.settings
}

async function loadSurveyBundle(supabase: any, surveyId: string) {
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
  const chunkSize = 500
  for (let i = 0; i < responseIds.length; i += chunkSize) {
    const chunk = responseIds.slice(i, i + chunkSize)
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

// GET: önbellek + roll-up (AI yok) — tek veya birleşik (?ids=a,b veya ?survey_id=)
export async function GET(req: NextRequest) {
  const s = sessionFromReq(req)
  if (!s || (s.role !== 'super_admin' && s.role !== 'org_admin')) {
    return NextResponse.json({ success: false, error: 'Yetkisiz' }, { status: 401 })
  }
  const supabase = getSupabaseAdmin()
  if (!supabase) return NextResponse.json({ success: false, error: 'Yapılandırma eksik' }, { status: 503 })

  const url = new URL(req.url)
  const ids = normalizeSurveyIds([
    ...String(url.searchParams.get('ids') || '')
      .split(',')
      .map((x) => x.trim()),
    String(url.searchParams.get('survey_id') || '').trim(),
  ])
  if (!ids.length) return NextResponse.json({ success: false, error: 'survey_id gerekli' }, { status: 400 })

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
  const settings = await loadOrgSettings(supabase, orgId)
  const config = readIdentityConfig(settings)
  if (!config) {
    return NextResponse.json({ success: true, configured: false, rollup: null, cached: null })
  }

  let analytics
  let questionCodeById: Record<string, string> = {}

  if (ids.length === 1) {
    const surveyId = ids[0]
    const bundle = await loadSurveyBundle(supabase, surveyId)
    analytics = computeSurveyAnalytics(bundle.questions as any, bundle.responses as any, bundle.answers)
    if (isPgEnabled()) {
      try {
        const { data: channels } = await pgRead<any>(
          'select id, label, group_label, expected_count from survey_channels where survey_id = $1 order by label asc',
          [surveyId]
        )
        if (channels?.length) {
          const respByChannel = new Map<string, number>()
          for (const r of bundle.responses) {
            const cid = r.channel_id ? String(r.channel_id) : ''
            if (!cid) continue
            respByChannel.set(cid, (respByChannel.get(cid) || 0) + 1)
          }
          analytics.channels = channels.map((c: any) => {
            const n = respByChannel.get(String(c.id)) || 0
            const suppressed = n > 0 && n < CHANNEL_MIN
            return {
              id: String(c.id),
              label: String(c.label),
              group_label: c.group_label ? String(c.group_label) : null,
              responses: n,
              expected_count: Number(c.expected_count) || null,
              participationPct: null,
              average: null,
              suppressed,
            }
          })
        }
      } catch {
        /* kanal yoksa devam */
      }
    }
    questionCodeById = await resolveQuestionCodesByText({
      organizationId: orgId,
      questions: (bundle.questions as any[]).map((q) => ({ id: String(q.id), text: String(q.text || '') })),
      supabase,
    })
  } else {
    const { combineSurveyAnalytics } = await import('@/lib/server/survey-combine')
    const inputs = []
    for (const sv of surveys) {
      const bundle = await loadSurveyBundle(supabase, sv.id)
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
    analytics = combined.analytics
    questionCodeById = combined.questionCodeById
  }

  const rollup = computeIdentityRollup(analytics, config, questionCodeById)
  const cached = await loadIdentityCache(supabase, ids)

  return NextResponse.json({
    success: true,
    configured: true,
    rollup,
    from_cache: !!cached,
    cached: cached
      ? {
          report: stripCombinedIdsMeta((cached as any).payload),
          model: (cached as any).model,
          response_count: (cached as any).response_count,
          created_at: (cached as any).created_at,
        }
      : null,
  })
}

export async function POST(req: NextRequest) {
  const s = sessionFromReq(req)
  if (!s || (s.role !== 'super_admin' && s.role !== 'org_admin')) {
    return NextResponse.json({ success: false, error: 'Yetkisiz' }, { status: 401 })
  }

  const rl = await rateLimitByUser(req, 'admin:surveys:identity-ai', String(s.uid || ''), 12, 60 * 1000)
  if (rl.blocked) {
    return NextResponse.json({ success: false, error: 'Çok fazla istek yapıldı' }, { status: 429, headers: rl.headers })
  }

  const supabase = getSupabaseAdmin()
  if (!supabase) return NextResponse.json({ success: false, error: 'Yapılandırma eksik' }, { status: 503 })

  const body = (await req.json().catch(() => ({}))) as Body
  const lang = (['tr', 'en', 'fr'].includes(String(body.lang)) ? body.lang : 'tr') as 'tr' | 'en' | 'fr'
  const refresh = body.refresh === true
  const ids = normalizeSurveyIds([
    ...(Array.isArray(body.survey_ids) ? body.survey_ids : []),
    body.survey_id ? String(body.survey_id) : '',
  ])
  if (!ids.length) return NextResponse.json({ success: false, error: 'survey_id gerekli' }, { status: 400 })

  // Org doğrulaması her anket için ayrı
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
  const settings = await loadOrgSettings(supabase, orgId)
  const config = readIdentityConfig(settings)
  if (!config) {
    return NextResponse.json({ success: false, error: 'identity_not_configured' }, { status: 400 })
  }

  // Refresh yok → kayıtlı identity raporu varsa AI çağırma (tek + birleşik).
  if (!refresh) {
    const cached = await loadIdentityCache(supabase, ids)
    if (cached) {
      // Roll-up'ı taze hesapla; rapor önbellekten.
      let analyticsCached
      let codesCached: Record<string, string> = {}
      if (ids.length === 1) {
        const bundle = await loadSurveyBundle(supabase, ids[0])
        analyticsCached = computeSurveyAnalytics(bundle.questions as any, bundle.responses as any, bundle.answers)
        codesCached = await resolveQuestionCodesByText({
          organizationId: orgId,
          questions: (bundle.questions as any[]).map((q) => ({ id: String(q.id), text: String(q.text || '') })),
          supabase,
        })
      } else {
        const { combineSurveyAnalytics } = await import('@/lib/server/survey-combine')
        const inputs = []
        for (const sv of surveys) {
          const bundle = await loadSurveyBundle(supabase, sv.id)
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
        analyticsCached = combined.analytics
        codesCached = combined.questionCodeById
      }
      const rollupCached = computeIdentityRollup(analyticsCached, config, codesCached)
      return NextResponse.json({
        success: true,
        from_cache: true,
        report: stripCombinedIdsMeta((cached as any).payload),
        rollup: rollupCached,
        model: (cached as any).model,
        response_count: (cached as any).response_count,
        cached_at: (cached as any).created_at,
      })
    }
  }

  // Tek anket: doğrudan; çoklu: combine
  let analytics
  let questionCodeById: Record<string, string> = {}
  const title = surveys.map((sv) => sv.title).join(' + ')

  if (ids.length === 1) {
    const bundle = await loadSurveyBundle(supabase, ids[0])
    if (!bundle.responses.length) {
      return NextResponse.json(
        { success: false, error: 'no_responses', message: 'Analiz için en az bir yanıt gerekli.' },
        { status: 400 }
      )
    }
    analytics = computeSurveyAnalytics(bundle.questions as any, bundle.responses as any, bundle.answers)
    questionCodeById = await resolveQuestionCodesByText({
      organizationId: orgId,
      questions: (bundle.questions as any[]).map((q) => ({ id: String(q.id), text: String(q.text || '') })),
      supabase,
    })
  } else {
    const { combineSurveyAnalytics } = await import('@/lib/server/survey-combine')
    const inputs = []
    for (const sv of surveys) {
      const bundle = await loadSurveyBundle(supabase, sv.id)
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
    analytics = combined.analytics
    questionCodeById = combined.questionCodeById
    if (!analytics.responseCount) {
      return NextResponse.json(
        { success: false, error: 'no_responses', message: 'Analiz için en az bir yanıt gerekli.' },
        { status: 400 }
      )
    }
  }

  const rollup = computeIdentityRollup(analytics, config, questionCodeById)
  const { system, user } = buildIdentityAiPrompt({ surveyTitle: title, rollup, config, lang })
  const ai = await openaiJson<IdentityAiReport>({ system, user, max_tokens: 2200, temperature: 0.3, timeoutMs: 55000 })

  if (!ai.ok) {
    const extremes = pickExtremeCriteria(rollup, lang)
    const fallback = {
      executiveSummary: '',
      swot: buildIdentityNumericSwot(rollup, lang),
      strongestCriteria: extremes.strongest,
      weakestCriteria: extremes.weakest,
      reinforce: [],
      uncoveredNote: '',
    }
    return NextResponse.json(
      { success: false, error: ai.error, detail: ai.detail, rollup, fallback },
      { status: ai.status || 502 }
    )
  }

  // Çerçeve SWOT yalnız S/W; model eski şemayla O/T dönerse düşür.
  const report: IdentityAiReport = {
    ...ai.data,
    swot: {
      strengths: Array.isArray(ai.data?.swot?.strengths) ? ai.data.swot.strengths : [],
      weaknesses: Array.isArray(ai.data?.swot?.weaknesses) ? ai.data.swot.weaknesses : [],
    },
  }
  // Önbelleğe yaz (tek + birleşik). kind='identity' CHECK'te olmalı
  // (sql/survey-ai-kind-identity.sql). Birleşikte __combined_ids meta ile ayrılır.
  const anchor = combinedAnchorId(ids)!
  const payloadToStore =
    ids.length > 1 ? withCombinedIdsMeta(report as any, ids) : (report as any)
  try {
    if (isPgEnabled()) {
      await withActor(buildActor(s), async (c) => {
        await c.query(
          `insert into survey_ai_analyses (survey_id, kind, payload, model, response_count)
             values ($1, $2, $3::jsonb, $4, $5)`,
          [anchor, 'identity', JSON.stringify(payloadToStore), ai.model, analytics.responseCount]
        )
      })
    } else {
      const { error: insertErr } = await supabase.from('survey_ai_analyses').insert({
        survey_id: anchor,
        kind: 'identity',
        payload: payloadToStore as any,
        model: ai.model,
        response_count: analytics.responseCount,
      })
      if (insertErr) throw insertErr
    }
  } catch (err) {
    console.error('[identity-analyze] survey_ai_analyses insert failed', {
      survey_id: anchor,
      kind: 'identity',
      combined: ids.length > 1,
      error: err instanceof Error ? err.message : String(err),
    })
  }

  return NextResponse.json({
    success: true,
    from_cache: false,
    report,
    rollup,
    model: ai.model,
    response_count: analytics.responseCount,
  })
}
