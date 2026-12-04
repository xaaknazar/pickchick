import { activeReasonCodes, readRuntimeRegisterSettings } from '@pickchick/menu-sync';
import type { RegisterSettings } from '@pickchick/contracts';
import type { DatabaseClient } from '@pickchick/database';
import { OrderError } from './errors.js';

/**
 * Register settings gates of the edge runtime (schema031, docs/operations/backoffice-register-settings.md).
 * Without an applied version (or on an edge without 031) the six built-in reasons stay the only
 * ones and every cash movement is free text, exactly as before.
 */
export const runtimeRegisterSettings = (client: DatabaseClient, branchId: string) =>
  readRuntimeRegisterSettings(client, branchId);

/** A void/refund reason must be active in the applied version (a built-in without one). */
export async function requireActiveReason(
  client: DatabaseClient,
  branchId: string,
  code: string,
): Promise<void> {
  if (!activeReasonCodes(await runtimeRegisterSettings(client, branchId)).has(code))
    throw new OrderError('REASON_UNKNOWN');
}

/** A cash in/out type must be active in the applied version and of the movement's direction. */
export async function requireCashType(
  client: DatabaseClient,
  branchId: string,
  code: string,
  direction: 'in' | 'out',
): Promise<RegisterSettings['cash_types'][number]> {
  const settings = await runtimeRegisterSettings(client, branchId);
  const type = settings?.cash_types.find((item) => item.code === code);
  if (!type || !type.active || type.direction !== direction)
    throw new OrderError('CASH_TYPE_UNKNOWN');
  return type;
}
