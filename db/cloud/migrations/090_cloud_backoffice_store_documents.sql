-- «Склад как в iiko» of the back office (owner 02.12.2026 and 03.12.2026: the stock repeats
-- iiko exactly; stage 3, docs/operations/backoffice-store-documents.md). The stock is kept on the
-- nomenclature of 084 by the stores of iiko: documents (приходная и расходная накладная, акт
-- списания, внутреннее перемещение, акт переработки, инвентаризация, акт реализации) with a date
-- and time, a number per document type, and the states of iiko: new (не проведён), processed
-- (проведён), deleted (удалён). A posted document may be edited or unposted; the balances and the
-- average costs are replayed from the posted documents, so an edit in the past re-posts
-- everything after it, as iiko does. Additive: new tables only; the ingredient stock of 017, 074
-- and 075 is not touched. Read and written by the API role
-- (infra/staging/store-documents-owner.mjs `grants`), BACKOFFICE_CALCULATOR_ENABLED.

-- The stores of a branch: the iiko stores of its department (ids = iiko). is_default = the
-- department's main store (iiko «Склад Кухня» at the owner's point).
CREATE TABLE bo_stores (
 branch_id uuid NOT NULL,
 organization_id uuid NOT NULL,
 id uuid NOT NULL,
 name text NOT NULL CHECK(length(name) BETWEEN 1 AND 200),
 is_default boolean NOT NULL DEFAULT false,
 deleted boolean NOT NULL DEFAULT false,
 updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(branch_id,id),
 FOREIGN KEY(branch_id,organization_id) REFERENCES branches(id,organization_id)
);
CREATE UNIQUE INDEX bo_stores_default_idx ON bo_stores(branch_id) WHERE is_default AND NOT deleted;

-- The last number given per document type and branch (iiko numbers each type on its own).
CREATE TABLE bo_store_document_numbers (
 branch_id uuid NOT NULL REFERENCES branches(id),
 document_type text NOT NULL CHECK(document_type IN ('incoming_invoice','outgoing_invoice',
   'writeoff','internal_transfer','processing','inventory','sales')),
 last_number integer NOT NULL CHECK(last_number>=0),
 PRIMARY KEY(branch_id,document_type)
);

-- One document. date_at is the moment of the document (iiko «Дата и время»), UTC. source manager =
-- typed in the back office; auto = the nightly act of realization of source_day (one per store).
CREATE TABLE bo_store_documents (
 id uuid PRIMARY KEY,
 branch_id uuid NOT NULL,
 organization_id uuid NOT NULL,
 document_type text NOT NULL CHECK(document_type IN ('incoming_invoice','outgoing_invoice',
   'writeoff','internal_transfer','processing','inventory','sales')),
 number text NOT NULL CHECK(length(number) BETWEEN 1 AND 40),
 date_at timestamptz NOT NULL,
 status text NOT NULL CHECK(status IN ('new','processed','deleted')),
 store_id uuid NOT NULL,
 store_to_id uuid NULL,
 counteragent text NOT NULL DEFAULT '' CHECK(length(counteragent)<=200),
 account text NOT NULL DEFAULT '' CHECK(account IN ('','staff_meal','representation',
   'dish_removal','spoilage','defect','dish_development','marketing','other')),
 comment text NOT NULL DEFAULT '' CHECK(length(comment)<=1000),
 revision integer NOT NULL CHECK(revision>=1),
 source text NOT NULL CHECK(source IN ('manager','auto')),
 source_day date NULL,
 created_by uuid NULL,
 updated_by uuid NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 processed_at timestamptz NULL,
 UNIQUE(branch_id,document_type,number),
 FOREIGN KEY(branch_id,organization_id) REFERENCES branches(id,organization_id),
 FOREIGN KEY(branch_id,store_id) REFERENCES bo_stores(branch_id,id),
 FOREIGN KEY(branch_id,store_to_id) REFERENCES bo_stores(branch_id,id),
 CHECK((document_type='internal_transfer') = (store_to_id IS NOT NULL)),
 CHECK(store_to_id IS DISTINCT FROM store_id),
 CHECK((document_type='writeoff') = (account<>'')),
 CHECK((document_type='sales') = (source='auto')),
 CHECK((source='auto') = (source_day IS NOT NULL)),
 CHECK((source='manager') = (created_by IS NOT NULL)),
 CHECK((status='processed') = (processed_at IS NOT NULL))
);
CREATE INDEX bo_store_documents_date_idx ON bo_store_documents(branch_id,date_at);
CREATE UNIQUE INDEX bo_store_documents_auto_idx ON bo_store_documents(branch_id,store_id,source_day)
 WHERE source='auto';

-- The lines of a document. amount = quantity in the main unit of the item (for an inventory the
-- counted amount is actual_amount and amount is 0). sum_minor = the money of an incoming or
-- outgoing invoice line (whole tiyn); direction = in (produced) or out (consumed) of a processing
-- act.
CREATE TABLE bo_store_document_lines (
 document_id uuid NOT NULL REFERENCES bo_store_documents(id) ON DELETE CASCADE,
 line_no integer NOT NULL CHECK(line_no BETWEEN 1 AND 2000),
 organization_id uuid NOT NULL,
 item_id uuid NOT NULL,
 amount numeric(20,9) NOT NULL CHECK(amount>=0),
 sum_minor bigint NULL CHECK(sum_minor BETWEEN 0 AND 99999999999999),
 actual_amount numeric(20,9) NULL CHECK(actual_amount>=0),
 direction text NULL CHECK(direction IN ('in','out')),
 PRIMARY KEY(document_id,line_no),
 FOREIGN KEY(organization_id,item_id) REFERENCES bo_nomenclature_items(organization_id,id)
);
CREATE INDEX bo_store_document_lines_item_idx ON bo_store_document_lines(organization_id,item_id);
