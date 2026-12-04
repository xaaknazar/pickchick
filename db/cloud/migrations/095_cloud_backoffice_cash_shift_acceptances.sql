-- «Кассовые смены и их приём» (stage 4 «Касса и зал», owner 04.12.2026; docs/operations/
-- backoffice-cash-shifts.md, packages/backoffice-core/src/cash-shifts.ts): the back office accepts
-- a closed cash shift of the cashier edge (its Z report, cloud 073) once, as in iiko «Принять
-- смену». Additive only: nothing here changes a row or a rule of an existing table.
--
-- Read and written by the API role only after `cash-shifts-owner.mjs grants on|write`
-- (infra/staging/cash-shifts-grants.mjs: `on` SELECT, `write` SELECT and INSERT).

-- The acceptance points at the Z report of the same branch: (shift_id, branch_id) of the report is
-- made a key (shift_id alone already is one, so every existing row satisfies it).
ALTER TABLE cloud_pos_shift_reports ADD CONSTRAINT cloud_pos_shift_reports_shift_branch_key
 UNIQUE(shift_id,branch_id);

-- One row per accepted shift, never changed or removed (no withdrawal of an acceptance: a later
-- owner command would be its own table). The discrepancies and the Webkassa receipts still pending
-- are a snapshot at the moment of the acceptance; the comment explains them and is required when
-- any of them is not zero.
CREATE TABLE bo_cash_shift_acceptances (
 shift_id uuid PRIMARY KEY,
 branch_id uuid NOT NULL,
 actor_id uuid NOT NULL REFERENCES catalog_managers(id),
 accepted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 comment text CHECK(comment=btrim(comment) AND length(comment) BETWEEN 3 AND 300
   AND comment !~ '[[:cntrl:]]'),
 discrepancy_minor bigint NOT NULL,
 terminal_discrepancy_minor bigint,
 pending_fiscal_count integer NOT NULL CHECK(pending_fiscal_count BETWEEN 0 AND 2147483647),
 FOREIGN KEY(shift_id,branch_id) REFERENCES cloud_pos_shift_reports(shift_id,branch_id),
 CHECK(comment IS NOT NULL OR (discrepancy_minor=0 AND coalesce(terminal_discrepancy_minor,0)=0
   AND pending_fiscal_count=0))
);
CREATE INDEX bo_cash_shift_acceptances_branch_idx ON bo_cash_shift_acceptances(branch_id,accepted_at);
CREATE TRIGGER bo_cash_shift_acceptances_immutable BEFORE UPDATE OR DELETE ON bo_cash_shift_acceptances
 FOR EACH ROW EXECUTE FUNCTION commerce_immutable();
