import type { Queryable } from '../db/pool.js';
import { formatUsd } from './format.js';
import { CLOSED_STAGES_SQL, type Stage } from './models.js';

export interface StageTotals {
  stage: Stage;
  probability: number;
  deals: number;
  amount_usd: number;
  weighted_usd: number;
}

/**
 * Open pipeline by stage with the weighted forecast (amount x stage probability), deals gone quiet, and won/lost
 * totals for deals closed in the last 90 days. Amounts come as numbers (for comparing) and formatted (for reading).
 */
export async function pipelineSummary(db: Queryable, ownerId?: number) {
  const params = ownerId === undefined ? [] : [ownerId];
  const ownerFilter = ownerId === undefined ? '' : 'AND d.owner_id = $1';
  const [stages, closed, stale] = await Promise.all([
    db.query<{ stage: Stage; probability: string; deals: number; cents: number }>(
      `SELECT s.stage, s.probability, count(d.id)::int AS deals, coalesce(sum(d.amount_cents), 0)::bigint AS cents
         FROM deal_stages s
         LEFT JOIN deals d ON d.stage = s.stage ${ownerFilter}
        WHERE NOT s.is_closed
        GROUP BY s.stage, s.probability, s.position
        ORDER BY s.position`,
      params,
    ),
    db.query<{ stage: 'won' | 'lost'; deals: number; cents: number }>(
      `SELECT d.stage, count(*)::int AS deals, coalesce(sum(d.amount_cents), 0)::bigint AS cents
         FROM deals d
        WHERE d.stage = ANY (${CLOSED_STAGES_SQL}) AND d.closed_at >= now() - interval '90 days' ${ownerFilter}
        GROUP BY d.stage`,
      params,
    ),
    db.query<{ deals: number }>(
      `SELECT count(*)::int AS deals FROM deals d
        WHERE NOT d.stage = ANY (${CLOSED_STAGES_SQL})
          AND coalesce(d.last_activity_at, d.created_at) < now() - interval '21 days' ${ownerFilter}`,
      params,
    ),
  ]);
  const weighted = (cents: number, probability: string): number => Math.round(cents * Number(probability));
  const byStage: StageTotals[] = stages.rows.map((row) => ({
    stage: row.stage,
    probability: Number(row.probability),
    deals: row.deals,
    amount_usd: row.cents / 100,
    weighted_usd: weighted(row.cents, row.probability) / 100,
  }));
  const won = closed.rows.find((row) => row.stage === 'won') ?? { deals: 0, cents: 0 };
  const lost = closed.rows.find((row) => row.stage === 'lost') ?? { deals: 0, cents: 0 };
  const openCents = stages.rows.reduce((sum, row) => sum + row.cents, 0);
  const weightedCents = stages.rows.reduce((sum, row) => sum + weighted(row.cents, row.probability), 0);
  const closedCount = won.deals + lost.deals;
  return {
    open_stages: byStage,
    open_deals: byStage.reduce((sum, row) => sum + row.deals, 0),
    open_pipeline_usd: openCents / 100,
    open_pipeline: formatUsd(openCents),
    weighted_forecast_usd: weightedCents / 100,
    weighted_forecast: formatUsd(weightedCents),
    stale_deals_21_days: stale.rows[0]?.deals ?? 0,
    last_90_days: {
      won_deals: won.deals,
      won_usd: won.cents / 100,
      won: formatUsd(won.cents),
      lost_deals: lost.deals,
      lost_usd: lost.cents / 100,
      lost: formatUsd(lost.cents),
      win_rate: closedCount === 0 ? null : Math.round((won.deals / closedCount) * 100) / 100,
    },
  };
}
