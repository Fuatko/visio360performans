#!/usr/bin/env node
/**
 * Migration (sql/survey-ai-kind-identity.sql) uygulandıktan sonra çalıştır.
 *
 * Kanıtlar:
 *  1) kind CHECK identity içeriyor
 *  2) POST refresh=true → AI + survey_ai_analyses kind=identity satır artışı
 *  3) POST refresh=false (2. çağrı) → from_cache=true, AI yok; GET de cache döner
 *
 * Env: BASE_URL, VISIO360_SESSION, PG_DATABASE_URL, SURVEY_ID?
 */
import { readFileSync, existsSync, unlinkSync } from 'node:fs'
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
const SURVEY_ID = process.env.SURVEY_ID || 'f4138982-5fa3-4629-8597-44ac31ebd053'
const DUMP = process.env.DUMP_AI_PROMPT_PATH || resolve(root, '.evidence-tmp/identity-ai-prompt.txt')

if (!SESSION) {
  console.error('VISIO360_SESSION gerekli')
  process.exit(1)
}
if (!process.env.PG_DATABASE_URL) {
  console.error('PG_DATABASE_URL gerekli')
  process.exit(1)
}

const client = new pg.Client({
  connectionString: process.env.PG_DATABASE_URL,
  ssl: /127\.0\.0\.1|localhost/.test(process.env.PG_DATABASE_URL || '')
    ? { rejectUnauthorized: false }
    : /sslmode=require|verify-full/.test(process.env.PG_DATABASE_URL || '')
      ? { rejectUnauthorized: false }
      : undefined,
})

async function api(method, path, body) {
  const t0 = Date.now()
  const resp = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      cookie: `visio360_session=${SESSION}`,
    },
    body: body ? JSON.stringify(body) : undefined,
  })
  const text = await resp.text()
  let json
  try {
    json = JSON.parse(text)
  } catch {
    json = { raw: text.slice(0, 300) }
  }
  return { status: resp.status, ms: Date.now() - t0, json, text }
}

async function countIdentity() {
  const r = await client.query(
    `select count(*)::int as n from survey_ai_analyses where survey_id = $1 and kind = 'identity'`,
    [SURVEY_ID]
  )
  return r.rows[0].n
}

async function main() {
  await client.connect()

  const con = await client.query(
    `select pg_get_constraintdef(oid) as def
       from pg_constraint
      where conname = 'survey_ai_analyses_kind_check'
        and conrelid = 'public.survey_ai_analyses'::regclass`
  )
  const def = con.rows[0]?.def || ''
  const allowsIdentity = def.includes("'identity'")
  console.log(JSON.stringify({ evidence: 1, constraint_def: def, allows_identity: allowsIdentity }, null, 2))
  if (!allowsIdentity) {
    console.error('FAIL evidence 1')
    process.exit(1)
  }

  const before = await countIdentity()
  if (existsSync(DUMP)) unlinkSync(DUMP)

  // Evidence 2: force AI + insert
  const post1 = await api('POST', '/api/admin/surveys/identity-analyze', {
    survey_id: SURVEY_ID,
    lang: 'tr',
    refresh: true,
  })
  const after = await countIdentity()
  const inserted = after > before
  console.log(
    JSON.stringify(
      {
        evidence: 2,
        before_identity_rows: before,
        after_identity_rows: after,
        inserted,
        http_status: post1.status,
        success: post1.json?.success,
        from_cache: post1.json?.from_cache,
        model: post1.json?.model,
        has_fallback: !!post1.json?.fallback,
        prompt_dumped: existsSync(DUMP),
        ms: post1.ms,
      },
      null,
      2
    )
  )
  if (
    post1.status !== 200 ||
    !post1.json?.success ||
    post1.json?.from_cache ||
    post1.json?.fallback ||
    !inserted
  ) {
    console.error('FAIL evidence 2')
    process.exit(1)
  }

  // Evidence 3: second call without refresh → cache, no AI
  if (existsSync(DUMP)) unlinkSync(DUMP)
  const post2 = await api('POST', '/api/admin/surveys/identity-analyze', {
    survey_id: SURVEY_ID,
    lang: 'tr',
    refresh: false,
  })
  const after2 = await countIdentity()
  const get1 = await api(
    'GET',
    `/api/admin/surveys/identity-analyze?survey_id=${encodeURIComponent(SURVEY_ID)}`
  )
  const cacheOk =
    post2.status === 200 &&
    post2.json?.success === true &&
    post2.json?.from_cache === true &&
    !!post2.json?.report &&
    !existsSync(DUMP) &&
    after2 === after &&
    get1.json?.from_cache === true &&
    !!get1.json?.cached?.report

  console.log(
    JSON.stringify(
      {
        evidence: 3,
        post_second: {
          http_status: post2.status,
          from_cache: post2.json?.from_cache,
          model: post2.json?.model,
          has_report: !!post2.json?.report,
          ms: post2.ms,
          prompt_dumped: existsSync(DUMP),
        },
        get_open: {
          http_status: get1.status,
          from_cache: get1.json?.from_cache,
          has_cached_report: !!get1.json?.cached?.report,
          cached_at: get1.json?.cached?.created_at || null,
          ms: get1.ms,
        },
        identity_rows_unchanged: after2 === after,
        PASS: cacheOk,
      },
      null,
      2
    )
  )

  await client.end()
  if (!cacheOk) {
    console.error('FAIL evidence 3')
    process.exit(1)
  }
  console.log(JSON.stringify({ ALL_PASS: true }, null, 2))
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
