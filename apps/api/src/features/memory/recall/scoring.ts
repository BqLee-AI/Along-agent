import { sqlTriggerHintMatches } from './lexical.js';

/**
 * Single source of truth for Gen-3 pure-PostgreSQL lexical scoring weights and SQL
 * expressions shared across Note Store (`service.ts`) and Account Store (`account-recall.ts`).
 * Keeping all weights and gate thresholds here prevents ranking drift across stores.
 */
export const LEXICAL_SCORING = {
  shortCardPoints: 80,
  shortBodyPoints: 40,
  triggerHintPoints: 120,
  cardIdfMultiplier: '18.0',
  bodyIdfMultiplier: '10.0',
  longQueryMinTerms: 4,
  longQueryIdfCoverageRatio: '0.20',
  longQueryCardHitsBypass: 2,
  exactPhraseCardPoints: 40,
  exactPhraseBodyPoints: 20,
  botTiebreakCap: 5,
} as const;

/**
 * Shared smooth-IDF CTEs (`corpus`, `term_idf`, `query_idf`) computed over an
 * `active_rows` CTE exposing `card_text` and `body_text` columns.
 */
export const sqlSmoothIdfCtes = (termsParam: string) => `corpus AS (
  SELECT count(*)::double precision AS total_docs FROM active_rows
),
term_idf AS (
  SELECT t AS term,
    ln((corpus.total_docs + 1.0) / (
      coalesce((
        SELECT count(*)::double precision FROM active_rows a
        WHERE strpos(a.card_text, t) > 0 OR strpos(a.body_text, t) > 0
      ), 0.0) + 1.0
    )) + 1.0 AS idf
  FROM unnest(${termsParam}::text[]) AS t
  CROSS JOIN corpus
),
query_idf AS (
  SELECT coalesce(sum(idf), 0.0) AS total_idf FROM term_idf
)`;

export const sqlShortTokenScore = (opts: {
  shortParam: string;
  cardExpr: string;
  bodyExpr: string;
}) => `CASE WHEN cardinality(${opts.shortParam}::text[]) > 0
  THEN coalesce((
    SELECT sum(CASE WHEN ${opts.cardExpr} ~* p THEN ${LEXICAL_SCORING.shortCardPoints} WHEN ${opts.bodyExpr} ~* p THEN ${LEXICAL_SCORING.shortBodyPoints} ELSE 0 END)::integer
    FROM unnest(${opts.shortParam}::text[]) p
  ), 0)
  ELSE 0 END`;

export const sqlTriggerHintScore = (opts: {
  queryParam: string;
  hintsExpr: string;
}) => `CASE WHEN cardinality(${opts.hintsExpr}) > 0 AND ${opts.queryParam}::text <> ''
  THEN coalesce((
    SELECT count(*)::integer * ${LEXICAL_SCORING.triggerHintPoints}
    FROM unnest(${opts.hintsExpr}) h
    WHERE ${sqlTriggerHintMatches(`${opts.queryParam}::text`, 'h')}
  ), 0)
  ELSE 0 END`;

export const sqlIdfTermScore = (opts: {
  termsParam: string;
  minMatchesParam: string;
  cardExpr: string;
  bodyExpr: string;
  /** Optional SQL boolean param that disables the long-query IDF coverage floor for disjunctive topic-bag queries. */
  disableCoverageGateParam?: string;
}) => `CASE WHEN cardinality(${opts.termsParam}::text[]) > 0
  THEN coalesce((
    SELECT CASE
      WHEN count(*) >= ${opts.minMatchesParam}::int
        AND (
          ${opts.disableCoverageGateParam ? `${opts.disableCoverageGateParam}::boolean IS TRUE OR ` : ''}cardinality(${opts.termsParam}::text[]) < ${LEXICAL_SCORING.longQueryMinTerms}
          OR sum(ti.idf) >= (SELECT total_idf FROM query_idf) * ${LEXICAL_SCORING.longQueryIdfCoverageRatio}
          OR count(*) FILTER (WHERE strpos(${opts.cardExpr}, ti.term) > 0) >= ${LEXICAL_SCORING.longQueryCardHitsBypass}
        )
      THEN round(sum(
        CASE WHEN strpos(${opts.cardExpr}, ti.term) > 0 THEN ti.idf * ${LEXICAL_SCORING.cardIdfMultiplier} ELSE ti.idf * ${LEXICAL_SCORING.bodyIdfMultiplier} END
      ))::integer
      ELSE 0 END
    FROM term_idf ti
    WHERE strpos(${opts.cardExpr}, ti.term) > 0 OR strpos(${opts.bodyExpr}, ti.term) > 0
  ), 0)
  ELSE 0 END`;

export const sqlExactPhraseBonus = (opts: {
  phraseParam: string;
  hasStructuredParam: string;
  idHitsExpr: string;
  baseScoreExpr: string;
  cardExpr: string;
  bodyExpr: string;
}) => `CASE
  WHEN ${opts.phraseParam}::text IS NOT NULL AND (${opts.hasStructuredParam}::boolean IS FALSE OR ${opts.idHitsExpr} > 0 OR ${opts.baseScoreExpr} > 0) THEN
    CASE
      WHEN strpos(${opts.cardExpr}, ${opts.phraseParam}) > 0 THEN ${LEXICAL_SCORING.exactPhraseCardPoints}
      WHEN strpos(${opts.bodyExpr}, ${opts.phraseParam}) > 0 THEN ${LEXICAL_SCORING.exactPhraseBodyPoints}
      ELSE 0
    END
  ELSE 0
END`;
