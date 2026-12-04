import { setTimeout as delay } from 'node:timers/promises';
import { createPool } from '@pickchick/database';
import { loadConfig } from '@pickchick/platform';
import { backofficeOptions, runStoreSalesActs } from '@pickchick/backoffice-core';

/**
 * «Акт реализации» every night as iiko writes it (stage 3 «Склад как в iiko»,
 * packages/backoffice-core/src/store-sales-acts.ts, docs/operations/backoffice-store-documents.md):
 * a separate process under the API role, like stock-consumption-worker. It runs only with
 * BACKOFFICE_ENABLED=true and BACKOFFICE_CALCULATOR_ENABLED=true; otherwise it logs `disabled` and
 * exits without touching the database. Every tick (15 min, `--once` for one tick) posts, for every
 * branch with a main store (bo_stores.is_default), the last closed Asia/Almaty day (closed at
 * 04:00 of the next day) and re-posts the two days before it (late cashier sync), as the system
 * (actor NULL); with cloud 091 the same pass writes the automatic write-offs of the day (staff
 * meal, marketing, dish removal) and routes the goods by the cooking place of the sold dish.
 * A re-post that changes nothing writes nothing. Without the 084/086/090 rights it
 * logs `not_ready` on every tick and writes nothing.
 * Logs carry counts only: no order, no name, no amount.
 */
const config = loadConfig('api');
const options = backofficeOptions(process.env);
if (config.backofficeEnabled !== true || options.calculatorEnabled !== true)
  console.log(JSON.stringify({ event: 'store_sales_acts', state: 'disabled' }));
else {
  const pool = createPool(config.databaseUrl),
    stop = new AbortController(),
    once = process.argv.includes('--once');
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => stop.abort());
  try {
    do {
      try {
        const tick = await runStoreSalesActs(pool, options, () => new Date());
        if (!tick.ready)
          console.log(JSON.stringify({ event: 'store_sales_acts', state: 'not_ready' }));
        else if (tick.created || tick.updated || tick.deleted || tick.errors || once)
          console.log(JSON.stringify({ event: 'store_sales_acts_tick', ...tick }));
        if (once && tick.errors) process.exitCode = 1;
      } catch {
        console.error(JSON.stringify({ event: 'store_sales_acts_tick_failed' }));
        if (once) process.exitCode = 1;
      }
      if (once || stop.signal.aborted) break;
      await delay(15 * 60_000, undefined, { signal: stop.signal }).catch(() => undefined);
    } while (!stop.signal.aborted);
  } finally {
    await pool.end();
  }
}
