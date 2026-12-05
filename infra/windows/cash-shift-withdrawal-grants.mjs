/**
 * Edge schema033 («Итоговое изъятие» at cash shift close, docs/operations/backoffice-cash-shifts.md
 * step 3): the one privilege 033 needs. The edge runtime closes a shift with its column-level
 * UPDATE (edge-runtime-grants.mjs), which does not reach a column added later, so it gets UPDATE on
 * local_cash_shifts.final_withdrawal_minor and nothing else. SELECT and INSERT are table-wide
 * already. Additive: edge-runtime-grants.mjs (a full reset) composes this after 033, and the
 * guarded 032 -> 033 step (cash-shift-withdrawal-upgrade-db.mjs) grants exactly this. Without it
 * the runtime answers pos/config without last_closing_balance_minor and refuses a withdrawal.
 */
export const CASH_SHIFT_WITHDRAWAL_MIGRATION = '033_edge_cash_shift_final_withdrawal.sql';
export const CASH_SHIFT_WITHDRAWAL_TABLE = 'local_cash_shifts';
export const CASH_SHIFT_WITHDRAWAL_COLUMN = 'final_withdrawal_minor';

const identifier = (value) => {
  if (typeof value !== 'string' || !/^[a-z][a-z0-9_]{0,62}$/.test(value))
    throw new Error('Invalid cash shift withdrawal grant identifier');
  return '"' + value + '"';
};

/** The privilege row this step adds, in the role|relation|column|privilege form of the tools. */
export function cashShiftWithdrawalEntry(role) {
  identifier(role);
  return `${role}|${CASH_SHIFT_WITHDRAWAL_TABLE}|${CASH_SHIFT_WITHDRAWAL_COLUMN}|UPDATE`;
}

/** Pure SQL for the runtime role (no REVOKE; the caller owns any reset). Needs an applied 033. */
export function cashShiftWithdrawalRuntimeGrantSql(role, schema = 'public') {
  return `GRANT UPDATE(${identifier(CASH_SHIFT_WITHDRAWAL_COLUMN)}) ON ${identifier(schema)}.${identifier(
    CASH_SHIFT_WITHDRAWAL_TABLE,
  )} TO ${identifier(role)};`;
}
