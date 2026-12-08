'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import { Card, CardBody, Button, Badge, toast } from '@/components/ui'
import { Loader2, Sparkles, RefreshCw, ChevronDown, ChevronRight } from 'lucide-react'
import { t, type Lang } from '@/lib/i18n'

type RollupCriterion = {
  id: string
  name: Record<string, string>
  desc?: Record<string, string>
  covered: boolean
  perceptionScore: number | null
  scoredAnswered: number
  noOpinion: number
  noOpinionPct: number
  primaryQuestions: Array<{ questionCode: string; text: string; scoredAverage: number | null }>
  relatedQuestions: Array<{ questionCode: string; text: string }>
  selfAssessment: number | null
}

type RollupDimension = {
  id: string
  name: Record<string, string>
  covered: boolean
  perceptionScore: number | null
  noOpinionPct: number
  criteria: RollupCriterion[]
  selfAssessment: number | null
}

type IdentityRollup = {
  frameworkKey: string
  frameworkVersion: string
  frameworkName: Record<string, string>
  scale: { min: number; max: number; labels: Record<string, Record<string, string>> }
  dimensions: RollupDimension[]
  uncoveredCriteria: Array<{ id: string; name: Record<string, string>; dimensionId: string }>
  channels?: Array<{
    id: string
    label: string
    responses: number
    suppressed: boolean
    dimensionScores: Array<{ id: string; perceptionScore: number | null }> | null
  }>
}

type IdentityReport = {
  executiveSummary?: string
  swot?: {
    strengths?: Array<{ name: string; detail?: string }>
    weaknesses?: Array<{ name: string; detail?: string }>
    opportunities?: Array<{ name: string; detail?: string }>
    threats?: Array<{ name: string; detail?: string }>
  }
  strongestCriteria?: Array<{ id: string; name: string; perceptionScore: number }>
  weakestCriteria?: Array<{ id: string; name: string; perceptionScore: number }>
  reinforce?: Array<{ criterionId: string; criterionName: string; actions: string[] }>
  uncoveredNote?: string
}

function loc(map: Record<string, string> | undefined, lang: string) {
  if (!map) return ''
  return map[lang] || map.tr || map.en || map.fr || Object.values(map)[0] || ''
}

export function SurveyIdentityPanel({
  surveyId,
  surveyIds,
  lang,
}: {
  surveyId?: string
  surveyIds?: string[]
  lang: Lang
}) {
  const [configured, setConfigured] = useState<boolean | null>(null)
  const [rollup, setRollup] = useState<IdentityRollup | null>(null)
  const [report, setReport] = useState<IdentityReport | null>(null)
  const [loading, setLoading] = useState(true)
  const [running, setRunning] = useState(false)
  const [openDims, setOpenDims] = useState<Record<string, boolean>>({})

  const idsKey = (surveyIds?.length ? surveyIds : surveyId ? [surveyId] : []).join(',')
  const ids = useMemo(() => (idsKey ? idsKey.split(',') : []), [idsKey])

  useEffect(() => {
    let alive = true
    ;(async () => {
      if (!ids.length) {
        setConfigured(false)
        setLoading(false)
        return
      }
      setLoading(true)
      try {
        // Tek anket: identity-analyze GET; çoklu: combined analytics
        if (ids.length === 1) {
          const resp = await fetch(
            `/api/admin/surveys/identity-analyze?survey_id=${encodeURIComponent(ids[0])}`
          )
          const payload = (await resp.json().catch(() => ({}))) as any
          if (!alive) return
          if (!resp.ok || !payload?.success) throw new Error(payload?.error || t('surveyIdentityFailed', lang))
          setConfigured(!!payload.configured)
          setRollup(payload.rollup || null)
          setReport(payload.cached?.report || null)
        } else {
          const resp = await fetch(
            `/api/admin/surveys/analytics/combined?ids=${encodeURIComponent(ids.join(','))}`
          )
          const payload = (await resp.json().catch(() => ({}))) as any
          if (!alive) return
          if (!resp.ok || !payload?.success) throw new Error(payload?.error || t('surveyIdentityFailed', lang))
          setConfigured(!!payload.identity)
          setRollup(payload.identity || null)
          setReport(null)
        }
      } catch (e: any) {
        if (alive) toast(e?.message || t('surveyIdentityFailed', lang), 'error')
        setConfigured(false)
      } finally {
        if (alive) setLoading(false)
      }
    })()
    return () => {
      alive = false
    }
  }, [ids, lang])

  const runAi = useCallback(async () => {
    if (!ids.length) return
    setRunning(true)
    try {
      const body =
        ids.length === 1
          ? { survey_id: ids[0], lang, refresh: !!report }
          : { survey_ids: ids, lang, refresh: true }
      const resp = await fetch('/api/admin/surveys/identity-analyze', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      const payload = (await resp.json().catch(() => ({}))) as any
      if (!resp.ok || !payload?.success) {
        if (payload?.fallback) {
          setReport(payload.fallback)
          if (payload.rollup) setRollup(payload.rollup)
        }
        toast(payload?.detail || payload?.error || t('surveyIdentityAiFailed', lang), 'error')
        return
      }
      setReport(payload.report)
      if (payload.rollup) setRollup(payload.rollup)
      toast(t('surveyIdentityAiDone', lang), 'success')
    } catch (e: any) {
      toast(e?.message || t('surveyIdentityAiFailed', lang), 'error')
    } finally {
      setRunning(false)
    }
  }, [ids, lang, report])

  if (loading) {
    return (
      <div className="flex items-center justify-center py-10">
        <Loader2 className="w-6 h-6 animate-spin text-[var(--brand)]" />
      </div>
    )
  }

  // Kurumda çerçeve yoksa bölüm hiç görünmez
  if (!configured || !rollup) return null

  const fwName = loc(rollup.frameworkName, lang)

  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div>
          <h3 className="text-base font-semibold text-[var(--foreground)]">{t('surveyIdentityTitle', lang)}</h3>
          <p className="text-xs text-[var(--muted)] mt-0.5">
            {fwName} · {rollup.frameworkVersion}
          </p>
          <p className="text-xs text-[var(--muted)] mt-1">{t('surveyIdentityPerceptionNote', lang)}</p>
        </div>
        <Button onClick={runAi} disabled={running} size="sm">
          {running ? <Loader2 className="w-4 h-4 animate-spin" /> : report ? <RefreshCw className="w-4 h-4" /> : <Sparkles className="w-4 h-4" />}
          {running
            ? t('surveyIdentityAiRunning', lang)
            : report
              ? t('surveyIdentityAiRerun', lang)
              : t('surveyIdentityAiRun', lang)}
        </Button>
      </div>

      <div className="grid gap-3 md:grid-cols-2">
        {rollup.dimensions.map((d) => {
          const open = !!openDims[d.id]
          return (
            <Card key={d.id}>
              <CardBody className="space-y-3">
                <button
                  type="button"
                  className="flex w-full items-start justify-between gap-2 text-left"
                  onClick={() => setOpenDims((p) => ({ ...p, [d.id]: !open }))}
                >
                  <div>
                    <div className="text-sm font-semibold text-[var(--foreground)]">
                      {d.id}. {loc(d.name, lang)}
                    </div>
                    <div className="mt-1 flex flex-wrap gap-2 text-xs">
                      <Badge variant="success">
                        {t('surveyIdentityPerception', lang)}: {d.perceptionScore ?? '—'}
                      </Badge>
                      <Badge variant="gray">
                        {t('surveyIdentitySelfAssessment', lang)}: {d.selfAssessment ?? '—'}
                      </Badge>
                      <Badge variant="warning">
                        {t('surveyNoOpinion', lang)}: %{d.noOpinionPct}
                      </Badge>
                    </div>
                  </div>
                  {open ? <ChevronDown className="w-4 h-4 text-[var(--muted)]" /> : <ChevronRight className="w-4 h-4 text-[var(--muted)]" />}
                </button>

                {open && (
                  <div className="space-y-2 border-t border-[var(--border)] pt-2">
                    {d.criteria.map((c) => (
                      <div key={c.id} className="rounded-lg bg-[var(--surface-2)] px-3 py-2 text-sm">
                        <div className="font-medium text-[var(--foreground)]">
                          {c.id} · {loc(c.name, lang)}
                        </div>
                        {!c.covered ? (
                          <div className="mt-1 text-xs text-[var(--muted)]">{t('surveyIdentityUncovered', lang)}</div>
                        ) : (
                          <div className="mt-1 flex flex-wrap gap-2 text-xs text-[var(--muted)]">
                            <span>
                              {t('surveyIdentityPerception', lang)}: {c.perceptionScore ?? '—'}
                            </span>
                            <span>
                              {t('surveyIdentitySelfAssessment', lang)}: {c.selfAssessment ?? '—'}
                            </span>
                            <span>
                              {t('surveyNoOpinion', lang)}: %{c.noOpinionPct}
                            </span>
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </CardBody>
            </Card>
          )
        })}
      </div>

      {rollup.uncoveredCriteria.length > 0 && (
        <Card>
          <CardBody>
            <div className="text-sm font-semibold text-[var(--foreground)] mb-2">
              {t('surveyIdentityUncoveredList', lang)}
            </div>
            <ul className="text-sm text-[var(--muted)] space-y-1">
              {rollup.uncoveredCriteria.map((u) => (
                <li key={u.id}>
                  {u.id} · {loc(u.name, lang)}
                </li>
              ))}
            </ul>
          </CardBody>
        </Card>
      )}

      {rollup.channels && rollup.channels.length > 0 && (
        <Card>
          <CardBody>
            <div className="text-sm font-semibold text-[var(--foreground)] mb-2">
              {t('surveyIdentityChannelNote', lang)}
            </div>
            <div className="overflow-x-auto">
              <table className="min-w-full text-sm">
                <thead className="bg-[var(--surface-2)]">
                  <tr>
                    <th className="px-3 py-2 text-left">{t('channelLabel', lang)}</th>
                    <th className="px-3 py-2 text-left">{t('channelResponses', lang)}</th>
                    <th className="px-3 py-2 text-left">{t('surveyIdentityPerception', lang)}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border)]">
                  {rollup.channels.map((c) => (
                    <tr key={c.id}>
                      <td className="px-3 py-2">{c.label}</td>
                      <td className="px-3 py-2">{c.responses}</td>
                      <td className="px-3 py-2">
                        {c.suppressed || !c.dimensionScores
                          ? t('channelSuppressed', lang)
                          : t('surveyIdentityChannelOpen', lang)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </CardBody>
        </Card>
      )}

      {report && (
        <Card>
          <CardBody className="space-y-4">
            <div className="text-sm font-semibold text-[var(--foreground)]">{t('surveyIdentitySwotTitle', lang)}</div>
            {report.executiveSummary ? (
              <p className="text-sm text-[var(--foreground)]">{report.executiveSummary}</p>
            ) : null}
            <div className="grid gap-3 md:grid-cols-2">
              {(
                [
                  ['strengths', 'swotStrengths'],
                  ['weaknesses', 'swotWeaknesses'],
                  ['opportunities', 'swotOpportunities'],
                  ['threats', 'swotThreats'],
                ] as const
              ).map(([key, labelKey]) => (
                <div key={key} className="rounded-lg border border-[var(--border)] p-3">
                  <div className="mb-2 text-xs font-semibold uppercase tracking-wide text-[var(--muted)]">
                    {t(labelKey, lang)}
                  </div>
                  <ul className="space-y-1 text-sm">
                    {(report.swot?.[key] || []).map((item, i) => (
                      <li key={i}>
                        <span className="font-medium">{item.name}</span>
                        {item.detail ? <span className="text-[var(--muted)]"> — {item.detail}</span> : null}
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
            {report.reinforce && report.reinforce.length > 0 && (
              <div>
                <div className="mb-2 text-sm font-semibold">{t('surveyIdentityReinforce', lang)}</div>
                <div className="space-y-2">
                  {report.reinforce.map((r) => (
                    <div key={r.criterionId} className="rounded-lg bg-[var(--surface-2)] px-3 py-2 text-sm">
                      <div className="font-medium">
                        {r.criterionId} · {r.criterionName}
                      </div>
                      <ul className="mt-1 list-disc pl-5 text-[var(--muted)]">
                        {(r.actions || []).map((a, i) => (
                          <li key={i}>{a}</li>
                        ))}
                      </ul>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </CardBody>
        </Card>
      )}
    </div>
  )
}
