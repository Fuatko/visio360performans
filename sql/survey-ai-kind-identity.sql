-- ============================================================
-- survey_ai_analyses.kind — 'identity' değeri
-- ============================================================
-- Kimlik çerçevesi AI okuması (identity-analyze) önbelleği için.
-- Şema genişlemesi yok: yalnız CHECK listesine 'identity' eklenir.
-- Idempotent: 'identity' zaten varsa no-op.
-- ============================================================
-- DOĞRULAMA (prod, 2026-12-08, read-only):
--   tablo     = public.survey_ai_analyses
--   kısıt     = survey_ai_analyses_kind_check
--   tanım     = CHECK (kind = ANY (ARRAY[
--                 'swot','sentiment','summary','recommend','trend']))
--   NOT: survey_ai_reports adında tablo YOK.
-- ============================================================

do $$
declare
  def text;
begin
  select pg_get_constraintdef(oid)
    into def
  from pg_constraint
  where conname = 'survey_ai_analyses_kind_check'
    and conrelid = 'public.survey_ai_analyses'::regclass;

  -- Zaten 'identity' içeriyorsa dokunma (pg_get_constraintdef: ...'identity'::text...).
  if def is not null and position('''identity''' in def) > 0 then
    raise notice 'survey_ai_analyses_kind_check already allows identity — skip';
    return;
  end if;

  if def is not null then
    alter table public.survey_ai_analyses
      drop constraint survey_ai_analyses_kind_check;
  end if;

  alter table public.survey_ai_analyses
    add constraint survey_ai_analyses_kind_check
    check (kind in ('swot', 'sentiment', 'summary', 'recommend', 'trend', 'identity'));
end $$;

comment on constraint survey_ai_analyses_kind_check on public.survey_ai_analyses is
  'Allowed AI analysis kinds: swot, sentiment, summary, recommend, trend, identity.';
