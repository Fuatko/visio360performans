#!/usr/bin/env npx tsx
/**
 * organizations.settings.identity_framework alanına çerçeve yazar.
 * Mevcut settings'i okuyup üzerine birleştirir; diğer anahtarları ezmez.
 *
 * Kullanım: npx tsx scripts/seed-identity-framework.ts <org_id>
 * (veya: node scripts/seed-identity-framework.mjs <org_id>)
 *
 * Önce PG_DATABASE_URL, yoksa Supabase service role dener.
 */
import { readFileSync, existsSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const root = resolve(__dirname, '..')

function loadEnvLocal() {
  for (const f of ['.env.visio360.tmp', '.env.local', '.env']) {
    const p = resolve(root, f)
    if (!existsSync(p)) continue
    for (const line of readFileSync(p, 'utf8').split('\n')) {
      const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/)
      if (!m) continue
      const k = m[1]
      let v = m[2].trim()
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
        v = v.slice(1, -1)
      }
      if (!process.env[k]) process.env[k] = v
    }
  }
}

loadEnvLocal()

const orgId = String(process.argv[2] || '').trim()
if (!orgId) {
  console.error('Kullanım: npx tsx scripts/seed-identity-framework.ts <org_id>')
  process.exit(1)
}

const jsonPath = resolve(__dirname, 'data/lasallien-identity-framework.json')
if (!existsSync(jsonPath)) {
  console.error('Çerçeve JSON bulunamadı:', jsonPath)
  process.exit(1)
}

const identityFramework = JSON.parse(readFileSync(jsonPath, 'utf8'))
const mapCount = Object.keys(identityFramework.question_map || {}).length

function summarize(rowName: string, prevKeys: string[], settings: any) {
  const fw = settings?.identity_framework
  const afterKeys = Object.keys(settings || {}).sort()
  const preserved = prevKeys.filter((k) => k !== 'identity_framework').every((k) => k in (settings || {}))
  console.log(
    JSON.stringify(
      {
        org_id: orgId,
        org_name: rowName,
        framework_key: fw?.framework?.key || null,
        question_map_count: Object.keys(fw?.question_map || {}).length,
        expected_map_count: mapCount,
        settings_keys_before: prevKeys,
        settings_keys_after: afterKeys,
        other_keys_preserved: preserved,
      },
      null,
      2
    )
  )
}

async function seedViaPg() {
  const connectionString = process.env.PG_DATABASE_URL
  if (!connectionString) return false
  const pg = await import('pg')
  const client = new pg.Client({
    connectionString,
    ssl: /sslmode=require/.test(connectionString) ? { rejectUnauthorized: false } : undefined,
  })
  await client.connect()
  try {
    const before = await client.query<{ id: string; settings: any; name: string }>(
      'select id, name, settings from organizations where id = $1 limit 1',
      [orgId]
    )
    if (!before.rows.length) throw new Error('Kurum bulunamadı: ' + orgId)
    const row = before.rows[0]
    const prev =
      row.settings && typeof row.settings === 'object' && !Array.isArray(row.settings)
        ? { ...row.settings }
        : {}
    const prevKeys = Object.keys(prev).sort()
    const next = { ...prev, identity_framework: identityFramework }
    await client.query('update organizations set settings = $2::jsonb where id = $1', [
      orgId,
      JSON.stringify(next),
    ])
    const after = await client.query<{ settings: any }>(
      'select settings from organizations where id = $1 limit 1',
      [orgId]
    )
    summarize(row.name, prevKeys, after.rows[0]?.settings || {})
  } finally {
    await client.end()
  }
  return true
}

async function seedViaSupabase() {
  const url = (process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || '').replace(/\/$/, '')
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || ''
  if (!url || !key) return false
  const { createClient } = await import('@supabase/supabase-js')
  const sb = createClient(url, key)
  const { data: row, error } = await sb.from('organizations').select('id, name, settings').eq('id', orgId).maybeSingle()
  if (error || !row) throw new Error(error?.message || 'Kurum bulunamadı')
  const prev = row.settings && typeof row.settings === 'object' && !Array.isArray(row.settings) ? { ...row.settings } : {}
  const prevKeys = Object.keys(prev).sort()
  const next = { ...prev, identity_framework: identityFramework }
  const { error: upErr } = await sb.from('organizations').update({ settings: next }).eq('id', orgId)
  if (upErr) throw new Error(upErr.message)
  const { data: after } = await sb.from('organizations').select('settings').eq('id', orgId).maybeSingle()
  summarize(row.name, prevKeys, after?.settings || {})
  return true
}

async function main() {
  if (await seedViaPg()) return
  if (await seedViaSupabase()) return
  console.error('PG_DATABASE_URL veya SUPABASE_URL+SERVICE_ROLE_KEY gerekli')
  process.exit(1)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
