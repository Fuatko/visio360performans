#!/usr/bin/env node
/**
 * organizations.settings.identity_framework yazar (merge).
 * Kullanım: node scripts/seed-identity-framework.mjs <org_id>
 */
import { readFileSync, existsSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createClient } from '@supabase/supabase-js'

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
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1)
      if (!process.env[m[1]]) process.env[m[1]] = v
    }
  }
}
loadEnv()

const orgId = String(process.argv[2] || '').trim()
if (!orgId) {
  console.error('Kullanım: node scripts/seed-identity-framework.mjs <org_id>')
  process.exit(1)
}

const jsonPath = resolve(__dirname, 'data/lasallien-identity-framework.json')
const identityFramework = JSON.parse(readFileSync(jsonPath, 'utf8'))
const mapCount = Object.keys(identityFramework.question_map || {}).length

const url = (process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || '').replace(/\/$/, '')
const key = process.env.SUPABASE_SERVICE_ROLE_KEY || ''
if (!url || !key) {
  console.error('SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY gerekli')
  process.exit(1)
}

const sb = createClient(url, key)

const { data: row, error } = await sb.from('organizations').select('id, name, settings').eq('id', orgId).maybeSingle()
if (error || !row) {
  console.error('Kurum okunamadı:', error?.message || 'not found')
  process.exit(1)
}

const prev = row.settings && typeof row.settings === 'object' && !Array.isArray(row.settings) ? { ...row.settings } : {}
const prevKeys = Object.keys(prev).sort()
const next = { ...prev, identity_framework: identityFramework }

const { error: upErr } = await sb.from('organizations').update({ settings: next }).eq('id', orgId)
if (upErr) {
  console.error('Yazma hatası:', upErr.message)
  process.exit(1)
}

const { data: after } = await sb.from('organizations').select('settings').eq('id', orgId).maybeSingle()
const settings = after?.settings || {}
const fw = settings.identity_framework
const afterKeys = Object.keys(settings).sort()
const preserved = prevKeys.filter((k) => k !== 'identity_framework').every((k) => k in settings)

console.log(
  JSON.stringify(
    {
      org_id: orgId,
      org_name: row.name,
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
