-- «Итоговое изъятие» at cash shift close (stage 4, owner 04.12.2026;
-- docs/operations/backoffice-cash-shifts.md step 3), as in iiko: the cashier of a sales shift
-- takes cash out of the drawer at closing (by default all of it); the rest is the closing balance,
-- offered to the next shift of the desk as its opening cash. One nullable column: NULL for every
-- existing shift and for a close without a withdrawal (exactly the close before 033). Set only
-- together with the close of a sales shift, between 0 and the counted cash. Nothing else changes;
-- the runtime's UPDATE right on this column is granted by the guarded upgrade step, not here.
ALTER TABLE local_cash_shifts ADD COLUMN final_withdrawal_minor bigint;
ALTER TABLE local_cash_shifts ADD CONSTRAINT local_cash_shift_final_withdrawal CHECK (
  final_withdrawal_minor IS NULL OR (state = 'closed' AND sales_mode
    AND final_withdrawal_minor >= 0 AND final_withdrawal_minor <= counted_cash_minor));
