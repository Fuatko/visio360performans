#!/usr/bin/env node
/**
 * Migration (sql/survey-ai-kind-identity.sql) uygulandıktan sonra çalıştır.
 *
 * Kanıt: POST /api/admin/surveys/identity-analyze sonrası
 * survey_ai_analyses'te kind='identity' satırı oluşur.
 *
 * Gerekli env:
 *   BASE_URL          (örn. http://127.0.0.1:3460)
 *   VISIO360_SESSION  (super_admin oturum cookie değeri)
 *   PG_DATABASE_URL   (veya SSH/psql ile doğrula)
 *   SURVEY_ID         (varsayılan: Visio Academy Eksen 2 demo)
 *
 * Kullanım:
 *   BASE_URL=... VISIO360_SESSION=... PG_DATABASE_URL=... node scripts/verify-identity-ai-cache.mjs
 */
import { readFileSync, existsSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'

const __dirname = dirname(fileURLToPath(import.meta.url))
const root = resolve(__dirname, '..')

function loadEnv() {
  for (const f of ['.env.visio360.tmp', '.env.local', '.env']) {
    const p = resolve(root, f)
    if (!existsSync(p)) continue
    for (const line of readFileSync(p, 'utf8').split('\n')) {
      const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/)
      if (!m) continue
      let v = m[2].trim()
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
        v = v.slice(1, -1)
      }
      if (!process.env[m[1]]) process.env[m[1]] = v
    }
  }
}
loadEnv()

const BASE = (process.env.BASE_URL || 'http://127.0.0.1:3460').replace(/\/$/, '')
const SESSION = (process.env.VISIO360_SESSION || '').trim()
const SURVEY_ID =
  process.env.SURVEY_ID || 'f4138982-5fa3-4629-8597-44ac31ebd053'
const LANG = process.env.LANG_AI || 'tr'

if (!SESSION) {
  console.error('VISIO360_SESSION gerekli (visio360_session cookie değeri)')
  process.exit(1)
}
if (!process.env.PG_DATABASE_URL) {
  console.error('PG_DATABASE_URL gerekli (insert doğrulaması için)')
  process.exit(1)
}

const client = new pg.Client({
  connectionString: process.env.PG_DATABASE_URL,
  ssl: /sslmode=require|verify-full/.test(process.env.PG_DATABASE_URL || '')
    ? { rejectUnauthorized: false }
    : undefined,
})

async function main() {
  // 1) Kısıt 'identity' içeriyor mu?
  await client.connect()
  const con = await client.query(
    `select pg_get_constraintdef(oid) as def
       from pg_constraint
      where conname = 'survey_ai_analyses_kind_check'
        and conrelid = 'public.survey_ai_analyses'::regclass`
  )
  const def = con.rows[0]?.def || ''
  const allowsIdentity = def.includes("'identity'")
  console.log(
    JSON.stringify(
      {
        step: 'constraint',
        table: 'survey_ai_analyses',
        constraint: 'survey_ai_analyses_kind_check',
        def,
        allows_identity: allowsIdentity,
      },
      null,
      2
    )
  )
  if (!allowsIdentity) {
    console.error('FAIL: kind CHECK henüz identity içermiyor — önce sql/survey-ai-kind-identity.sql uygula')
    process.exit(1)
  }

  const before = await client.query(
    `select count(*)::int as n
       from survey_ai_analyses
      where survey_id = $1 and kind = 'identity'`,
    [SURVEY_ID]
  )
  const beforeN = before.rows[0].n

  // 2) Gerçek API çağrısı
  const resp = await fetch(`${BASE}/api/admin/surveys/identity-analyze`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      cookie: `visio360_session=${SESSION}`,
    },
    body: JSON.stringify({ survey_id: SURVEY_ID, lang: LANG }),
  })
  const bodyText = await resp.text()
  let body
  try {
    body = JSON.parse(bodyText)
  } catch {
    body = { raw: bodyText.slice(0, 400) }
  }
  console.log(
    JSON.stringify(
      {
        step: 'api',
        http_status: resp.status,
        success: body?.success,
        model: body?.model || null,
        has_fallback: !!body?.fallback,
        body_first_200: bodyText.slice(0, 200),
      },
      null,
      2
    )
  )
  if (resp.status !== 200 || !body?.success || body?.fallback) {
    console.error('FAIL: identity-analyze gerçek AI başarısı vermedi')
    process.exit(1)
  }

  // 3) kind=identity satırı
  const after = await client.query(
    `select id, kind, model, response_count, created_at,
            left(payload::text, 120) as payload_head
       from survey_ai_analyses
      where survey_id = $1 and kind = 'identity'
      order by created_at desc
      limit 3`,
    [SURVEY_ID]
  )
  const afterN = (
    await client.query(
      `select count(*)::int as n from survey_ai_analyses where survey_id = $1 and kind = 'identity'`,
      [SURVEY_ID]
    )
  ).rows[0].n

  const latest = after.rows[0] || null
  const ok = afterN > beforeN && latest && latest.kind === 'identity'
  console.log(
    JSON.stringify(
      {
        step: 'db_row',
        before_identity_rows: beforeN,
        after_identity_rows: afterN,
        inserted: afterN > beforeN,
        latest,
        PASS: ok,
      },
      null,
      2
    )
  )

  await client.end()
  process.exit(ok ? 0 : 1)
}

main().catch(async (e) => {
  console.error(e)
  try {
    await client.end()
  } catch {
    /* */
  }
  process.exit(1)
})
