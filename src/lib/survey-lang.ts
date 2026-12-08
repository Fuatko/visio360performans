import type { Lang } from '@/lib/i18n'

function asLang(v: unknown): Lang | null {
  const s = String(v ?? '')
    .trim()
    .toLowerCase()
  if (s === 'tr' || s === 'en' || s === 'fr') return s
  return null
}

/** navigator.language / Accept-Language benzeri değer → anket dili. */
export function langFromBrowser(nav: string | null | undefined): Lang | null {
  const s = String(nav ?? '')
    .trim()
    .toLowerCase()
  if (!s) return null
  // "fr-FR", "fr", "fr_FR" → fr
  const primary = s.split(/[-_;,]/)[0]?.trim() || ''
  return asLang(primary)
}

/**
 * Davet dil sırası: ?lang → localStorage → tarayıcı dili → tr.
 * Admin arayüz dili buraya girmez.
 */
export function resolveSurveyLangFrom(opts: {
  queryLang?: string | null
  storedLang?: string | null
  browserLang?: string | null
}): Lang {
  return (
    asLang(opts.queryLang) ||
    asLang(opts.storedLang) ||
    langFromBrowser(opts.browserLang) ||
    'tr'
  )
}
