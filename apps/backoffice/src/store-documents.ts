import { element as el, button, field, select } from './dom.js';
import { ApiError, message } from './api.js';
import { cards, labelledCards } from './ui-fixes.js';
import { salesCsvText } from './sales-report-model.js';
import { dialog } from './nomenclature-editor.js';
import { dmy, type NomenclatureList } from './nomenclature-model.js';
import {
  ACCOUNT_LABELS,
  ACTION_LABELS,
  COUNTERAGENT_LABELS,
  DIRECTION_LABELS,
  DOCUMENT_TYPE_LABELS,
  MANUAL_TYPES,
  STATE_LABELS,
  STOCK_ITEM_TYPES,
  STORE_DOCUMENT_TYPES,
  WRITEOFF_ACCOUNTS,
  almatyMoment,
  amountText,
  balanceRows,
  balancesCsvRows,
  balancesPrintModel,
  blankLine,
  commandReason,
  defaultStore,
  documentActions,
  documentPrintModel,
  documentTitle,
  documentsJournalCsv,
  documentsJournalPrintModel,
  documentsQuery,
  draftOf,
  draftProblem,
  draftSum,
  inventoryDifference,
  isPast,
  moneyText,
  momentText,
  newDraft,
  pastBlocked,
  periodProblem,
  priceMinor,
  PLACE_RULES_REASON,
  SALES_ITEM_WARNING_LABELS,
  SOURCE_FILTER_LABELS,
  autoNoteText,
  bySource,
  isAutoDocument,
  lastAutoDay,
  mainStore,
  placeRows,
  placeRulesCommand,
  placeRulesCount,
  placeRulesDirty,
  placeRulesDraft,
  placeRulesErrorText,
  placeRulesProblem,
  placeRulesWritable,
  placeStoreOptions,
  placeStoreText,
  rulesText,
  salesActCommand,
  salesActGroups,
  salesActHeadline,
  salesActReason,
  salesActResult,
  salesDayProblem,
  salesDocumentText,
  salesWarningText,
  saveCommand,
  shiftDay,
  stateCommand,
  storeChoices,
  storeText,
  unitPrice,
  type SalesActResult,
  type Balances,
  type DocumentAction,
  type DocumentDraft,
  type DocumentList,
  type LineDraft,
  type PlaceRules,
  type PlaceRulesDraft,
  type SourceFilter,
  type Store,
  type StoreDocument,
  type StoreDocumentType,
  type StorePrintSheet,
  type WriteoffAccount,
} from './store-documents-model.js';
import {
  OPENING_LINES_MAX,
  OPENING_STATUS_LABELS,
  openingCommands,
  openingPreview,
  openingReason,
  openingTable,
  readTable,
  savedNumber,
  type OpeningPreview,
  type OpeningStatus,
} from './store-opening-import.js';

/**
 * «Склад» inside «Номенклатура» (owner 02-03.12.2026: the warehouse exactly as in iiko). The
 * journal of stock documents of the branch by period, type and store; the balances of a store
 * at any date and time; and the document itself: приходная и расходная накладная, акт списания
 * со счётом, внутреннее перемещение, акт переработки, инвентаризация (the act of realization
 * is written by the nightly run and only read here). A document is saved as a draft, posted,
 * edited while posted, unposted, deleted and brought back as a draft, as in iiko.
 */
export type StoreDocumentsCallbacks = {
  stores: () => Promise<Store[]>;
  balances: (at: string) => Promise<Balances>;
  documents: (query: Record<string, string>) => Promise<DocumentList>;
  document: (id: string) => Promise<{ stores: Store[]; document: StoreDocument }>;
  scope: () => string;
  changed: () => void;
  /** The server reports store_documents_edit (the API role may write the 090 relations). */
  editable: () => boolean;
  execute: (command: Record<string, unknown>, reason: string) => Promise<unknown>;
  /** The answer of the last command that went through (store_sales_act_post shows it). */
  lastResult: () => unknown;
  can: (permission: string) => boolean;
  rights: (permission: string) => string | null;
  /**
   * «Склады списания» (owner 04.12.2026, as in iiko): GET ?store=place_rules, while the server
   * reports store_place_rules (rulesAvailable); written with store_place_rules_save and the right
   * stock.settings.
   */
  placeRules?: () => Promise<PlaceRules>;
  rulesAvailable?: () => boolean;
};
type View = 'documents' | 'balances' | 'rules';
type RulesEditor = {
  draft: PlaceRulesDraft;
  busy: boolean;
  error: string;
  conflict: boolean;
  saved: boolean;
};
type Editor = {
  /** The saved document, null while it is new or loading. */
  doc: StoreDocument | null;
  draft: DocumentDraft | null;
  /** Id of the document being opened (null: a new one). */
  id: string | null;
  error: string;
  conflict: boolean;
  dirty: boolean;
  busy: boolean;
};

const PAST_HINT = 'Документ с датой до сегодняшнего дня меняет только управляющий.';
const SALES_PAST_HINT = 'Акт реализации за прошлый день формирует только управляющий.';
/** Rows of the opening preview shown at once (the document takes all matched ones). */
const OPENING_SHOWN = 300;
const today = () => almatyMoment().slice(0, 10);
const errorText = (error: unknown) =>
  error instanceof ApiError && error.code === 'CONFLICT' && !error.reason
    ? 'Документ только что изменили в другом окне. Загрузите его заново и повторите правку.'
    : message(error);
const isConflict = (error: unknown) =>
  error instanceof ApiError && error.code === 'CONFLICT' && !error.reason;

function downloadCsv(name: string, rows: string[][]) {
  const url = URL.createObjectURL(
    new Blob([salesCsvText(rows)], { type: 'text/csv;charset=utf-8' }),
  );
  const a = el('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function printStoreSheet(sheet: StorePrintSheet) {
  document.querySelector('.sp-print-root')?.remove();
  const root = el('div', 'sp-print-root');
  root.dataset.testid = 'sd-print-root';
  root.append(el('h1', '', sheet.title));
  for (const [k, v] of sheet.facts) root.append(el('p', '', `${k}: ${v}`));
  const t = el('table', 'costing-sheet');
  const thead = el('thead');
  const headRow = el('tr');
  for (const h of sheet.head) headRow.append(el('th', '', h));
  thead.append(headRow);
  const tbody = el('tbody');
  for (const cells of sheet.rows) {
    const tr = el('tr');
    for (const c of cells) tr.append(el('td', '', c));
    tbody.append(tr);
  }
  if (sheet.footer.length) {
    const tr = el('tr');
    for (const c of sheet.footer) tr.append(el('th', '', c));
    tbody.append(tr);
  }
  t.append(thead, tbody);
  root.append(t, el('p', '', sheet.signatures));
  document.body.append(root);
  document.documentElement.classList.add('sp-printing');
  const done = () => {
    document.documentElement.classList.remove('sp-printing');
    root.remove();
  };
  window.addEventListener('afterprint', done, { once: true });
  window.print();
  setTimeout(() => {
    if (document.documentElement.classList.contains('sp-printing')) done();
  }, 60000);
}

function table(head: string[], rows: (string | Node)[][], testId: string, empty: string) {
  const wrap = el('div', 'inventory-table'),
    t = el('table', 'op-table'),
    h = el('thead'),
    tr = el('tr');
  for (const text of head) {
    const th = el('th', '', text);
    th.scope = 'col';
    tr.append(th);
  }
  h.append(tr);
  const body = el('tbody');
  for (const cells of rows) {
    const row = el('tr');
    for (const cell of cells) {
      const td = el('td');
      td.append(cell);
      row.append(td);
    }
    body.append(row);
  }
  t.append(h, body);
  wrap.append(t);
  wrap.dataset.testid = testId;
  if (!rows.length) wrap.append(el('p', 'op-note', empty));
  return cards(wrap, head);
}
function alert(text: string) {
  const n = el('p', 'notice error', text);
  n.setAttribute('role', 'alert');
  return n;
}
function statusBadge(status: keyof typeof STATE_LABELS) {
  const b = el(
    'span',
    'op-badge' + (status === 'processed' ? ' good' : status === 'deleted' ? ' bad' : ''),
    STATE_LABELS[status],
  );
  b.dataset.testid = 'sd-status';
  return b;
}

export class StoreDocumentsPage {
  private scopeKey = '';
  private view: View = 'documents';
  private stores: Store[] | null = null;
  private storesLoading = false;
  private storesError = '';
  private filter = { from: shiftDay(today(), 6), to: today(), type: '', store_id: '' };
  /** The quick filter of the journal (on the page: the server does not take it). */
  private source: SourceFilter = '';
  private list: DocumentList | null = null;
  private listFor = '';
  private listError = '';
  private balanceAt = almatyMoment();
  private balances: Balances | null = null;
  private balancesFor = '';
  private balancesError = '';
  private balanceStore = '';
  private balanceQuery = '';
  private editor: Editor | null = null;
  private items: NomenclatureList | null = null;
  private body: HTMLElement | null = null;
  private statusLine: HTMLElement | null = null;
  private rules: PlaceRules | null = null;
  private rulesFor = '';
  private rulesError = '';
  private rulesEditor: RulesEditor | null = null;

  constructor(private readonly callbacks: StoreDocumentsCallbacks) {}

  clear() {
    this.scopeKey = '';
    this.view = 'documents';
    this.stores = null;
    this.storesError = '';
    this.list = null;
    this.listFor = '';
    this.listError = '';
    this.balances = null;
    this.balancesFor = '';
    this.balancesError = '';
    this.balanceStore = '';
    this.editor = null;
    this.source = '';
    this.rules = null;
    this.rulesFor = '';
    this.rulesError = '';
    this.rulesEditor = null;
  }
  /** A change of login or branch starts the page anew. */
  private checkScope() {
    const scope = this.callbacks.scope();
    if (scope !== this.scopeKey) {
      this.clear();
      this.scopeKey = scope;
    }
  }
  private rulesOn() {
    return Boolean(this.callbacks.placeRules && this.callbacks.rulesAvailable?.());
  }
  /** «Склады списания» change with stock.settings, while the server writes off by them. */
  private canRules() {
    return placeRulesWritable(this.rules, this.callbacks.can);
  }

  /** May this person write stock documents at all (server flag and the role's right). */
  private canWrite() {
    return this.callbacks.editable() && this.callbacks.can('store_docs.write');
  }
  private canPast() {
    return this.callbacks.can('store_docs.write_past');
  }

  /** The body redrawn in place (a focused date or search keeps its focus). */
  private redraw() {
    if (this.body?.isConnected) {
      this.body.replaceChildren();
      this.drawBody(this.body);
      this.drawStatus();
    } else this.callbacks.changed();
  }

  private loadStores() {
    if (this.stores || this.storesLoading) return;
    this.storesLoading = true;
    this.storesError = '';
    this.callbacks.stores().then(
      (v) => {
        this.storesLoading = false;
        this.stores = v;
        this.redraw();
      },
      () => {
        this.storesLoading = false;
        this.storesError = 'Не удалось загрузить склады. Обновите страницу.';
        this.redraw();
      },
    );
  }
  private loadList() {
    if (periodProblem(this.filter.from, this.filter.to)) return;
    const query = documentsQuery(this.filter);
    const key = `${this.callbacks.scope()}:${JSON.stringify(query)}`;
    if (this.listFor === key) return;
    this.listFor = key;
    this.listError = '';
    this.list = null;
    this.callbacks.documents(query).then(
      (v) => {
        if (this.listFor !== key) return;
        this.list = v;
        if (v.stores.length) this.stores = v.stores;
        this.redraw();
      },
      () => {
        if (this.listFor !== key) return;
        this.listFor = '';
        this.listError = 'Не удалось загрузить документы. Обновите страницу.';
        this.redraw();
      },
    );
  }
  private loadRules() {
    if (!this.rulesOn()) return;
    const key = this.callbacks.scope();
    if (this.rulesFor === key) return;
    this.rulesFor = key;
    this.rulesError = '';
    this.callbacks.placeRules!().then(
      (v) => {
        if (this.rulesFor !== key) return;
        this.rules = v;
        // A saved table comes back as the draft; unsaved choices of the person stay.
        if (!this.rulesEditor || !placeRulesDirty(v, this.rulesEditor.draft))
          this.rulesEditor = {
            draft: placeRulesDraft(v),
            busy: false,
            error: '',
            conflict: false,
            saved: this.rulesEditor?.saved ?? false,
          };
        this.redraw();
      },
      () => {
        if (this.rulesFor !== key) return;
        this.rulesError = 'Не удалось загрузить склады списания.';
        this.redraw();
      },
    );
  }
  private loadBalances() {
    const at = this.balanceAt;
    const key = `${this.callbacks.scope()}:${at}`;
    if (this.balancesFor === key) return;
    this.balancesFor = key;
    this.balancesError = '';
    this.balances = null;
    this.callbacks.balances(at).then(
      (v) => {
        if (this.balancesFor !== key) return;
        this.balances = v;
        if (v.stores.length) this.stores = v.stores;
        this.redraw();
      },
      () => {
        if (this.balancesFor !== key) return;
        this.balancesFor = '';
        this.balancesError = 'Не удалось загрузить остатки. Обновите страницу.';
        this.redraw();
      },
    );
  }
  /** Lists and balances come anew after a command (the replay moved). */
  private stale() {
    this.listFor = '';
    this.balancesFor = '';
  }

  /** Opens a saved document (id) for reading or editing. */
  open(id: string) {
    this.editor = {
      doc: null,
      draft: null,
      id,
      error: '',
      conflict: false,
      dirty: false,
      busy: false,
    };
    this.callbacks.document(id).then(
      (v) => {
        if (this.editor?.id !== id) return;
        if (v.stores.length) this.stores = v.stores;
        this.editor.doc = v.document;
        this.editor.draft = draftOf(v.document);
        this.callbacks.changed();
      },
      () => {
        if (this.editor?.id !== id) return;
        this.editor.error = 'Не удалось открыть документ. Обновите страницу.';
        this.callbacks.changed();
      },
    );
    this.callbacks.changed();
  }
  private create(type: StoreDocumentType) {
    this.editor = {
      doc: null,
      draft: newDraft(type, this.stores ?? [], almatyMoment(), crypto.randomUUID()),
      id: null,
      error: '',
      conflict: false,
      dirty: false,
      busy: false,
    };
    this.callbacks.changed();
  }
  private close() {
    if (this.editor?.dirty && !window.confirm('Закрыть документ без сохранения?')) return;
    this.editor = null;
    this.callbacks.changed();
  }

  render(host: HTMLElement, items: NomenclatureList | null) {
    this.checkScope();
    this.items = items;
    this.loadStores();
    this.loadRules();
    const page = el('div', 'store-docs');
    page.dataset.testid = 'store-docs';
    host.append(page);
    if (this.editor) {
      this.statusLine = null;
      this.renderEditor(page, this.editor);
      return;
    }
    if (this.view === 'rules' && !this.rulesOn()) this.view = 'documents';
    const status = el('p', 'op-note store-docs-status');
    status.dataset.testid = 'sd-status-line';
    this.statusLine = status;
    page.append(status);
    this.drawStatus();
    const tabs = el('nav', 'inventory-tabs');
    tabs.setAttribute('aria-label', 'Склад');
    for (const [key, label] of [
      ['documents', 'Документы'],
      ['balances', 'Остатки'],
      ...(this.rulesOn() ? ([['rules', 'Склады списания']] as const) : []),
    ] as const) {
      const b = button(
        label,
        () => {
          this.view = key;
          this.callbacks.changed();
        },
        'button' + (this.view === key ? ' selected' : ''),
        `sd-view-${key}`,
      );
      b.setAttribute('aria-pressed', String(this.view === key));
      tabs.append(b);
    }
    page.append(tabs);
    if (this.view === 'documents') this.renderDocumentsHead(page);
    else if (this.view === 'rules') this.renderRulesHead(page);
    else this.renderBalancesHead(page);
    const body = el('div', 'store-docs-body');
    this.body = body;
    page.append(body);
    this.drawBody(body);
  }

  private drawBody(body: HTMLElement) {
    if (this.storesError) {
      body.append(alert(this.storesError));
      return;
    }
    if (this.view === 'documents') this.drawDocuments(body);
    else if (this.view === 'rules') this.drawRules(body);
    else this.drawBalances(body);
  }

  /**
   * The line over the tabs (owner 04.12: convenient for the administrators): the main store, the
   * rules of writeoff and the day of the last automatic act in the journal's period.
   */
  private drawStatus() {
    const line = this.statusLine;
    if (!line) return;
    const parts: string[] = [];
    const main = this.stores ? mainStore(this.rules, this.stores) : null;
    if (main) parts.push(`Основной склад: ${main.name}`);
    if (this.rules)
      parts.push(
        this.rules.ready
          ? `Склады списания: ${placeRulesCount(this.rules) ? rulesText(placeRulesCount(this.rules)) : 'всё с основного'}`
          : 'Склады списания: пока не включены',
      );
    if (this.list) {
      const last = lastAutoDay(this.list.documents);
      parts.push(
        last ? `Последний автоматический акт: ${dmy(last)}` : 'Автоматических актов за период нет',
      );
    }
    line.textContent = parts.join(' · ');
    line.hidden = !parts.length;
  }

  /**
   * For the item card of «Номенклатура»: the store the sales of a dish with this cooking place are
   * written off from, or null while the rules are not loaded or not reported by the server.
   */
  placeStore(place: string | null): string | null {
    this.checkScope();
    if (!this.rulesOn()) return null;
    this.loadStores();
    this.loadRules();
    if (!this.rules || !this.stores) return null;
    return placeStoreText(this.rules, this.stores, place);
  }

  // -------------------------------------------------------------------------- journal ----

  private renderDocumentsHead(page: HTMLElement) {
    const head = el('div', 'inventory-toolbar');
    head.append(el('div', '', 'Складские документы'));
    if (this.canWrite()) {
      const create = select(
        'Новый документ',
        '',
        [
          { value: '', label: 'Выберите вид документа' },
          ...MANUAL_TYPES.map((t) => ({ value: t, label: DOCUMENT_TYPE_LABELS[t] })),
        ],
        (value) => {
          if (value) this.create(value as StoreDocumentType);
        },
        'sd-new',
      );
      head.append(create);
      const tools = el('div', 'nm-actions store-docs-tools');
      tools.append(
        button(
          'Сформировать акт реализации',
          () => this.salesActDialog(),
          'button',
          'sd-sales-act',
        ),
        button('Ввод остатков из iiko', () => this.openingDialog(), 'button', 'sd-opening'),
      );
      head.append(tools);
    }
    page.append(head);
    const filters = el('div', 'inventory-filters store-docs-filters');
    const change = () => {
      this.loadList();
      this.redraw();
    };
    filters.append(
      field(
        'С',
        this.filter.from,
        (v) => {
          this.filter.from = v;
          change();
        },
        { type: 'date', id: 'sd-from' },
      ),
      field(
        'По',
        this.filter.to,
        (v) => {
          this.filter.to = v;
          change();
        },
        { type: 'date', id: 'sd-to' },
      ),
      select(
        'Вид документа',
        this.filter.type,
        [
          { value: '', label: 'Все виды' },
          ...STORE_DOCUMENT_TYPES.map((t) => ({ value: t, label: DOCUMENT_TYPE_LABELS[t] })),
        ],
        (v) => {
          this.filter.type = v;
          change();
        },
        'sd-type',
      ),
      select(
        'Склад',
        this.filter.store_id,
        [
          { value: '', label: 'Все склады' },
          ...storeChoices(this.stores ?? [], [this.filter.store_id]).map((s) => ({
            value: s.id,
            label: s.name,
          })),
        ],
        (v) => {
          this.filter.store_id = v;
          change();
        },
        'sd-store-filter',
      ),
      // Automatic documents of the day (акт реализации, акты списания) or the ones typed by hand.
      select(
        'Создан',
        this.source,
        (Object.keys(SOURCE_FILTER_LABELS) as SourceFilter[]).map((k) => ({
          value: k,
          label: SOURCE_FILTER_LABELS[k],
        })),
        (v) => {
          this.source = v as SourceFilter;
          this.redraw();
        },
        'sd-source',
      ),
    );
    page.append(filters);
  }

  private drawDocuments(body: HTMLElement) {
    const problem = periodProblem(this.filter.from, this.filter.to);
    if (problem) {
      body.append(el('p', 'notice', problem));
      return;
    }
    this.loadList();
    if (this.listError) {
      body.append(alert(this.listError));
      return;
    }
    const v = this.list;
    if (!v || !this.stores) {
      body.append(el('p', 'op-note', 'Загружаем документы...'));
      return;
    }
    if (v.truncated)
      body.append(
        el('p', 'notice', 'Документов за период больше 500: показаны последние. Сузьте период.'),
      );
    const stores = this.stores;
    const shown = bySource(v.documents, this.source);
    const kind = (d: (typeof shown)[number]) => {
      if (!isAutoDocument(d)) return DOCUMENT_TYPE_LABELS[d.document_type];
      const cell = el('span', 'sd-kind');
      const badge = el('span', 'op-badge', 'Автоматически');
      badge.dataset.testid = 'sd-auto';
      cell.append(DOCUMENT_TYPE_LABELS[d.document_type], ' ', badge);
      return cell;
    };
    if (shown.length) {
      const bar = el('div', 'inventory-report-actions');
      const onCsv = () => {
        const file = `sklad-zhurnal-${this.filter.from}-${this.filter.to}.csv`;
        downloadCsv(file, documentsJournalCsv(stores, shown, this.filter.from, this.filter.to));
      };
      const onPrint = () => {
        const sheet = documentsJournalPrintModel(stores, shown, this.filter.from, this.filter.to);
        printStoreSheet(sheet);
      };
      bar.append(
        button('Скачать CSV', onCsv, 'button subtle', 'sd-journal-csv'),
        button('Печать', onPrint, 'button subtle', 'sd-journal-print'),
      );
      body.append(bar);
    }
    body.append(
      table(
        [
          'Номер',
          'Дата и время',
          'Вид документа',
          'Склад',
          'Контрагент или счёт',
          'Сумма',
          'Статус',
        ],
        shown.map((d) => {
          const open = button(d.number, () => this.open(d.id), 'link-button', 'sd-open');
          open.dataset.id = d.id;
          open.setAttribute('aria-label', `Открыть: ${documentTitle(d)}`);
          return [
            open,
            momentText(d.date_at),
            kind(d),
            storeText(stores, d),
            d.document_type === 'writeoff' && d.account
              ? ACCOUNT_LABELS[d.account]
              : d.counteragent || '-',
            moneyText(d.sum_minor),
            statusBadge(d.status),
          ];
        }),
        'sd-documents',
        this.source === 'auto'
          ? 'За этот период автоматических документов нет.'
          : this.source === 'manual'
            ? 'За этот период ручных документов нет.'
            : 'За этот период документов нет.',
      ),
    );
  }

  // ----------------------------------------------------------------- stores of writeoff ----

  private renderRulesHead(page: HTMLElement) {
    const head = el('div', 'inventory-toolbar');
    head.append(el('div', '', 'Склады списания'));
    page.append(head);
    const note = el(
      'p',
      'op-note',
      'Как в iiko: продажи блюда списываются со склада его места приготовления. Без правила - с основного склада.',
    );
    note.dataset.testid = 'sd-rules-explain';
    page.append(note);
  }

  private drawRules(body: HTMLElement) {
    this.loadRules();
    if (this.rulesError) {
      const n = alert(this.rulesError);
      n.append(
        ' ',
        button(
          'Загрузить заново',
          () => {
            this.rulesFor = '';
            this.rulesError = '';
            this.loadRules();
            this.redraw();
          },
          'button',
          'sd-rules-retry',
        ),
      );
      body.append(n);
      return;
    }
    const v = this.rules,
      e = this.rulesEditor;
    if (!v || !e || !this.stores) {
      body.append(el('p', 'op-note', 'Загружаем склады списания...'));
      return;
    }
    const stores = this.stores;
    const write = this.canRules();
    if (!v.ready) {
      const n = el(
        'p',
        'notice',
        'Склады списания пока не включены на сервере: все продажи списываются с основного склада.',
      );
      n.dataset.testid = 'sd-rules-not-ready';
      body.append(n);
    } else if (!write) {
      const n = el(
        'p',
        'op-note',
        'Склады списания меняет управляющий. Для вашей роли таблица только для просмотра.',
      );
      n.dataset.testid = 'sd-rules-readonly';
      body.append(n);
    }
    if (e.error) {
      const n = alert(e.error);
      n.dataset.testid = 'sd-rules-error';
      if (e.conflict)
        n.append(
          ' ',
          button(
            'Загрузить заново',
            () => {
              this.rulesEditor = null;
              this.rulesFor = '';
              this.loadRules();
              this.redraw();
            },
            'button primary',
            'sd-rules-reload',
          ),
        );
      body.append(n);
    }
    const rows = placeRows(v);
    const saved = el('p', 'notice', '');
    saved.dataset.testid = 'sd-rules-saved';
    saved.setAttribute('role', 'status');
    saved.textContent =
      'Склады списания сохранены. Они применятся к следующему акту реализации: ночью или по кнопке «Сформировать акт реализации».';
    saved.hidden = !e.saved;
    const dirtyNote = el('p', 'op-note', 'Есть несохранённые изменения.');
    dirtyNote.dataset.testid = 'sd-rules-dirty';
    const problem = el('p', 'notice error', '');
    problem.dataset.testid = 'sd-rules-problem';
    const save = button(
      'Сохранить',
      () => void this.saveRules(),
      'button primary',
      'sd-rules-save',
    );
    const reset = button(
      'Отменить',
      () => {
        e.draft = placeRulesDraft(v);
        e.error = '';
        this.redraw();
      },
      'button subtle',
      'sd-rules-reset',
    );
    const refresh = () => {
      const dirty = placeRulesDirty(v, e.draft);
      const p = placeRulesProblem(v, e.draft, stores);
      dirtyNote.hidden = !dirty;
      problem.textContent = p ?? '';
      problem.hidden = p === null;
      save.disabled = e.busy || !dirty || p !== null;
      reset.disabled = e.busy || !dirty;
      save.textContent = e.busy ? 'Сохраняем...' : 'Сохранить';
    };
    // Phone cards always: the table exists only behind store_place_rules.
    const head = ['Тип места приготовления', 'Склад'];
    body.append(
      labelledCards(
        table(
          head,
          rows.map(({ place }) => {
            const name = el('span', '', place.name);
            if (place.deleted) name.append(' ', el('span', 'op-badge bad', 'Удалён'));
            const current = e.draft[place.id] ?? '';
            let cell: Node;
            if (write) {
              const s = select(
                `Склад: ${place.name}`,
                current,
                placeStoreOptions(v, stores, current),
                (value) => {
                  e.draft[place.id] = value;
                  e.saved = false;
                  e.error = '';
                  saved.hidden = true;
                  refresh();
                },
              );
              const input = s.querySelector('select')!;
              input.dataset.testid = 'sd-rule-store';
              input.dataset.place = place.id;
              input.disabled = e.busy;
              // The label stays for screen readers; the column header names it on the screen.
              s.querySelector('.field-label')?.classList.add('visually-hidden');
              cell = s;
            } else {
              const t = el(
                'span',
                '',
                placeStoreOptions(v, stores, current).find((o) => o.value === current)?.label ??
                  '-',
              );
              t.dataset.testid = 'sd-rule-store-text';
              t.dataset.place = place.id;
              cell = t;
            }
            return [name, cell];
          }),
          'sd-rules',
          'Типов мест приготовления пока нет: они приходят из номенклатуры iiko. Все продажи списываются с основного склада.',
        ),
        head,
      ),
    );
    if (!write) return;
    refresh();
    const actions = el('div', 'nm-actions store-doc-actions');
    actions.dataset.testid = 'sd-rules-actions';
    actions.append(reset, save);
    body.append(problem, dirtyNote, actions, saved);
  }

  private async saveRules() {
    const v = this.rules,
      e = this.rulesEditor;
    if (!v || !e || e.busy || !this.canRules()) return;
    if (placeRulesProblem(v, e.draft, this.stores ?? []) || !placeRulesDirty(v, e.draft)) return;
    e.busy = true;
    e.error = '';
    e.conflict = false;
    e.saved = false;
    this.redraw();
    const failed = await this.callbacks.execute(placeRulesCommand(v, e.draft), PLACE_RULES_REASON);
    e.busy = false;
    if (failed) {
      e.error =
        (failed instanceof ApiError
          ? placeRulesErrorText({ code: failed.code, reason: failed.reason })
          : null) ?? message(failed);
      e.conflict = failed instanceof ApiError && failed.code === 'CONFLICT' && !failed.reason;
      this.redraw();
      return;
    }
    // The saved table comes again from the server; the draft is what it now holds.
    e.saved = true;
    this.rules = {
      ...v,
      rules: placeRulesCommand(v, e.draft).rules,
    };
    this.rulesFor = '';
    this.loadRules();
    this.redraw();
  }

  // ------------------------------------------------------------------------- balances ----

  private renderBalancesHead(page: HTMLElement) {
    const head = el('div', 'inventory-toolbar');
    head.append(el('div', '', 'Остатки на складе'));
    head.append(
      button(
        'Обновить',
        () => {
          this.balancesFor = '';
          this.loadBalances();
          this.redraw();
        },
        'button',
        'sd-balances-refresh',
      ),
    );
    page.append(head);
    if (!this.balanceStore && this.stores) this.balanceStore = defaultStore(this.stores);
    const filters = el('div', 'inventory-filters store-docs-filters');
    filters.append(
      select(
        'Склад',
        this.balanceStore,
        storeChoices(this.stores ?? [], [this.balanceStore]).map((s) => ({
          value: s.id,
          label: s.name,
        })),
        (v) => {
          this.balanceStore = v;
          this.redraw();
        },
        'sd-balances-store',
      ),
      field(
        'На дату и время',
        this.balanceAt,
        (v) => {
          if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(v)) return;
          this.balanceAt = v;
          this.loadBalances();
          this.redraw();
        },
        { type: 'datetime-local', id: 'sd-balances-at' },
      ),
      field(
        'Поиск: название или артикул',
        this.balanceQuery,
        (v) => {
          this.balanceQuery = v;
          this.redraw();
        },
        { id: 'sd-balances-search', max: 100 },
      ),
    );
    page.append(filters);
  }

  private drawBalances(body: HTMLElement) {
    this.loadBalances();
    if (this.balancesError) {
      body.append(alert(this.balancesError));
      return;
    }
    const b = this.balances;
    if (!b || !this.stores) {
      body.append(el('p', 'op-note', 'Считаем остатки...'));
      return;
    }
    if (!this.balanceStore) this.balanceStore = defaultStore(this.stores);
    const shown = balanceRows(b, this.balanceStore, this.balanceQuery);
    const store = this.stores.find((s) => s.id === this.balanceStore);
    const total = el('div', 'md-summary');
    total.dataset.testid = 'sd-balances-total';
    const item = (title: string, value: string, warn = false) => {
      const i = el('div', 'md-summary-item');
      i.append(el('strong', '', title), el('span', warn ? 'md-warn' : '', value));
      total.append(i);
    };
    item(store?.name ?? 'Склад', `на ${momentText(b.at)}`);
    item('Позиций', String(shown.rows.length));
    item('Сумма', moneyText(shown.sum_minor));
    if (shown.negative) item('В минусе', String(shown.negative), true);
    body.append(total);
    if (shown.rows.length) {
      const exportBar = el('div', 'inventory-report-actions');
      const storeName = store?.name ?? 'Склад';
      const onPrint = () => printStoreSheet(balancesPrintModel(storeName, b.at, shown));
      exportBar.append(
        button(
          'Скачать CSV',
          () =>
            downloadCsv(
              `ostatki-${b.at.slice(0, 10)}.csv`,
              balancesCsvRows(storeName, b.at, shown.rows),
            ),
          'button subtle',
          'sd-balances-csv',
        ),
        button('Печать', onPrint, 'button subtle', 'sd-balances-print'),
      );
      body.append(exportBar);
    }
    body.append(
      table(
        ['Название', 'Артикул', 'Остаток', 'Ед. изм.', 'Средняя себестоимость', 'Сумма'],
        shown.rows.map((r) => [
          r.name || 'позиция удалена',
          r.num || '-',
          el('span', r.amount.startsWith('-') ? 'md-warn' : '', amountText(r.amount)),
          r.unit || '-',
          moneyText(r.avg_cost_minor),
          moneyText(r.sum_minor),
        ]),
        'sd-balances',
        'На этом складе на эту дату остатков нет.',
      ),
    );
    body.append(
      el(
        'p',
        'op-note',
        'Как в iiko: остаток - по проведённым документам до выбранного момента; сумма - по средней себестоимости склада. Минус допускается: проверьте приход или инвентаризацию.',
      ),
    );
  }

  // --------------------------------------------------------------------------- editor ----

  private renderEditor(page: HTMLElement, e: Editor) {
    const bar = el('div', 'inventory-toolbar');
    bar.append(button('← К документам', () => this.close(), 'button', 'sd-back'));
    if (e.draft && this.stores) {
      const currentDraft = e.draft;
      const currentStores = this.stores;
      bar.append(
        button(
          'Печать',
          () => printStoreSheet(documentPrintModel(currentDraft, e.doc, currentStores)),
          'button subtle',
          'sd-print',
        ),
      );
    }
    page.append(bar);
    if (e.error && !e.draft) {
      page.append(alert(e.error));
      return;
    }
    const d = e.draft;
    if (!d || !this.stores) {
      page.append(el('p', 'op-note', 'Открываем документ...'));
      return;
    }
    const doc = e.doc;
    const status = doc?.status ?? null;
    const actions = documentActions({
      document_type: d.document_type,
      status,
      source: doc?.source,
    });
    const now = today();
    const write = this.canWrite();
    const originalPast = doc !== null && isPast(doc.date_at, now);
    // Fields change only in a draft or posted document of a writer (the past with its right).
    const fields = write && actions.includes('save') && !(originalPast && !this.canPast());

    const title = el(
      'h2',
      'nomenclature-title',
      doc ? documentTitle(doc) : `${DOCUMENT_TYPE_LABELS[d.document_type]}: новый документ`,
    );
    title.dataset.testid = 'sd-title';
    const head = el('div', 'store-doc-head');
    head.append(title);
    if (status) head.append(statusBadge(status));
    page.append(head);
    if (isAutoDocument({ document_type: d.document_type, source: doc?.source })) {
      const note = el(
        'p',
        'op-note',
        autoNoteText({
          document_type: d.document_type,
          account: d.account,
          source_day: doc?.source_day ?? null,
        }),
      );
      note.dataset.testid = 'sd-auto-note';
      page.append(note);
    } else if (!write)
      page.append(
        el(
          'p',
          'op-note',
          this.callbacks.editable()
            ? (this.callbacks.rights('store_docs.write') ??
                'Для вашей роли документ только для просмотра.')
            : 'Документы склада пока только для просмотра: запись не включена на сервере.',
        ),
      );
    else if (status === 'deleted')
      page.append(
        el('p', 'op-note', 'Документ удалён. Чтобы его изменить, верните его в черновик.'),
      );

    if (e.error) {
      const n = alert(e.error);
      n.dataset.testid = 'sd-error';
      if (e.conflict && e.id)
        n.append(
          button(
            'Загрузить заново',
            () => {
              e.dirty = false;
              this.open(e.id!);
            },
            'button primary',
            'sd-reload',
          ),
        );
      page.append(n);
    }

    if (fields) page.append(this.headerForm(d, e));
    else page.append(this.headerFacts(d));
    page.append(fields ? this.linesForm(d, e) : this.linesView(d, doc));
    if (d.comment && !fields) page.append(el('p', 'nomenclature-text', d.comment));

    if (!write || !actions.length) return;
    const box = el('div', 'nm-actions store-doc-actions');
    box.dataset.testid = 'sd-actions';
    const hint = el('p', 'op-note');
    hint.dataset.testid = 'sd-past-hint';
    const buttons: [DocumentAction, HTMLButtonElement][] = actions.map((a) => {
      const b = button(
        ACTION_LABELS[a],
        () => void this.act(e, a),
        a === 'post' || (a === 'save' && !actions.includes('post')) || a === 'restore'
          ? 'button primary'
          : a === 'delete'
            ? 'button subtle'
            : 'button',
        `sd-${a}`,
      );
      return [a, b];
    });
    const refresh = () => {
      const blocked = pastBlocked(doc?.date_at ?? null, d.date_at, today(), this.canPast());
      for (const [, b] of buttons) b.disabled = e.busy || blocked;
      hint.textContent = blocked
        ? `Дата документа раньше сегодняшнего дня. ${this.callbacks.rights('store_docs.write_past') ?? PAST_HINT}`
        : '';
      hint.hidden = !blocked;
    };
    page.addEventListener('input', refresh);
    refresh();
    box.append(...buttons.map(([, b]) => b));
    page.append(hint, box);
  }

  private headerFacts(d: DocumentDraft) {
    const stores = this.stores ?? [];
    const facts: [string, string][] = [
      ['Вид документа', DOCUMENT_TYPE_LABELS[d.document_type]],
      ['Дата и время', momentText(d.date_at)],
    ];
    if (d.document_type === 'internal_transfer') {
      facts.push(['Со склада', storeText(stores, { store_id: d.store_id, store_to_id: null })]);
      facts.push(['На склад', storeText(stores, { store_id: d.store_to_id, store_to_id: null })]);
    } else facts.push(['Склад', storeText(stores, { store_id: d.store_id, store_to_id: null })]);
    const party = COUNTERAGENT_LABELS[d.document_type];
    if (party) facts.push([party, d.counteragent || '-']);
    if (d.document_type === 'writeoff')
      facts.push(['Счёт списания', d.account ? ACCOUNT_LABELS[d.account] : '-']);
    const dl = el('dl', 'nomenclature-facts');
    dl.dataset.testid = 'sd-facts';
    for (const [k, v] of facts) dl.append(el('dt', '', k), el('dd', '', v));
    return dl;
  }

  private headerForm(d: DocumentDraft, e: Editor) {
    const f = el('fieldset', 'dc-group');
    f.append(el('legend', '', 'Документ'));
    const grid = el('div', 'form-grid');
    const dirty = () => (e.dirty = true);
    const choices = storeChoices(this.stores ?? [], [d.store_id, d.store_to_id]).map((s) => ({
      value: s.id,
      label: s.name,
    }));
    const transfer = d.document_type === 'internal_transfer';
    grid.append(
      field(
        'Дата и время',
        d.date_at,
        (v) => {
          d.date_at = v;
          dirty();
        },
        {
          type: 'datetime-local',
          id: 'sd-date',
          hint: this.canPast()
            ? 'Как в iiko: можно и прошлую дату, остатки после неё пересчитаются.'
            : 'Сегодня или позже. Прошлые даты: ' +
              (this.callbacks.rights('store_docs.write_past') ?? PAST_HINT),
        },
      ),
      select(
        transfer ? 'Со склада' : 'Склад',
        d.store_id,
        [{ value: '', label: 'Выберите склад' }, ...choices],
        (v) => {
          d.store_id = v;
          dirty();
        },
        'sd-store',
      ),
    );
    if (transfer)
      grid.append(
        select(
          'На склад',
          d.store_to_id,
          [{ value: '', label: 'Выберите склад' }, ...choices],
          (v) => {
            d.store_to_id = v;
            dirty();
          },
          'sd-store-to',
        ),
      );
    const party = COUNTERAGENT_LABELS[d.document_type];
    if (party)
      grid.append(
        field(
          party,
          d.counteragent,
          (v) => {
            d.counteragent = v;
            dirty();
          },
          { id: 'sd-counteragent', max: 200 },
        ),
      );
    if (d.document_type === 'writeoff')
      grid.append(
        select(
          'Счёт списания',
          d.account,
          [
            { value: '', label: 'Выберите счёт' },
            ...WRITEOFF_ACCOUNTS.map((a) => ({ value: a, label: ACCOUNT_LABELS[a] })),
          ],
          (v) => {
            d.account = v as WriteoffAccount | '';
            dirty();
          },
          'sd-account',
        ),
      );
    f.append(grid);
    f.append(
      field(
        'Комментарий',
        d.comment,
        (v) => {
          d.comment = v;
          dirty();
        },
        { id: 'sd-comment', max: 1000, multiline: true },
      ),
    );
    return f;
  }

  /** Columns of the lines by the kind of document. */
  private columns(t: StoreDocumentType, form: boolean) {
    const invoice = t === 'incoming_invoice' || t === 'outgoing_invoice';
    return [
      '№',
      'Позиция',
      ...(t === 'processing' ? ['Движение'] : []),
      'Ед. изм.',
      t === 'inventory' ? 'Фактический остаток' : 'Количество',
      ...(t === 'inventory' ? ['Расчётный остаток', 'Разница'] : []),
      ...(invoice
        ? [t === 'incoming_invoice' ? 'Сумма, ₸' : 'Сумма продажи, ₸', 'Цена за ед.']
        : []),
      ...(t === 'incoming_invoice' ? [] : ['Себестоимость']),
      ...(form ? [''] : []),
    ];
  }

  private linesView(d: DocumentDraft, doc: StoreDocument | null) {
    const t = d.document_type;
    const lines = doc?.lines ?? [];
    const wrap = el('div');
    wrap.append(el('h3', '', `Строки: ${lines.length}`));
    wrap.append(
      table(
        this.columns(t, false),
        lines.map((l) => {
          const name = l.name ? `${l.name}${l.num ? ' · ' + l.num : ''}` : 'позиция удалена';
          const amount = t === 'inventory' ? (l.actual_amount ?? '0') : l.amount;
          const diff =
            t === 'inventory' ? inventoryDifference(amountText(amount), l.book_amount) : null;
          return [
            String(l.line_no),
            name,
            ...(t === 'processing' ? [l.direction ? DIRECTION_LABELS[l.direction] : '-'] : []),
            l.unit || '-',
            amountText(amount),
            ...(t === 'inventory'
              ? [
                  l.book_amount === null ? '-' : amountText(l.book_amount),
                  diff === null ? '-' : amountText(diff),
                ]
              : []),
            ...(t === 'incoming_invoice' || t === 'outgoing_invoice'
              ? [
                  moneyText(l.sum_minor),
                  l.sum_minor === null ? '-' : moneyText(priceMinor(l.amount, l.sum_minor)),
                ]
              : []),
            ...(t === 'incoming_invoice' ? [] : [moneyText(l.cost_minor)]),
          ];
        }),
        'sd-lines',
        'В документе нет строк.',
      ),
    );
    wrap.append(this.totals(d, doc));
    return wrap;
  }

  private totals(d: DocumentDraft, doc: StoreDocument | null) {
    const box = el('div', 'md-summary');
    box.dataset.testid = 'sd-totals';
    const add = (k: string, v: string) => {
      const i = el('div', 'md-summary-item');
      i.append(el('strong', '', k), el('span', '', v));
      box.append(i);
    };
    const sum = draftSum(d);
    if (sum !== null) add('Сумма документа', moneyText(sum));
    const costs = (doc?.lines ?? []).map((l) => l.cost_minor);
    if (d.document_type !== 'incoming_invoice' && costs.some((c) => c !== null))
      add(
        'Себестоимость',
        moneyText(costs.reduce((s: bigint, c) => s + BigInt(c ?? '0'), 0n).toString()),
      );
    add('Строк', String(d.lines.length));
    return box;
  }

  private linesForm(d: DocumentDraft, e: Editor) {
    const t = d.document_type;
    const f = el('fieldset', 'dc-group');
    f.dataset.testid = 'sd-lines-form';
    f.append(el('legend', '', t === 'inventory' ? 'Пересчёт' : 'Строки'));
    // The items a stock document takes, as «название · артикул» (iiko: no services).
    const byLabel = new Map<string, { id: string; name: string; num: string; unit: string }>();
    for (const i of this.items?.items ?? []) {
      if (i.deleted || !STOCK_ITEM_TYPES.includes(i.type)) continue;
      byLabel.set(i.num ? `${i.name} · ${i.num}` : i.name, {
        id: i.id,
        name: i.name,
        num: i.num,
        unit: i.unit ?? '',
      });
    }
    const datalist = el('datalist');
    datalist.id = 'sd-items';
    for (const label of [...byLabel.keys()].sort((a, b) => a.localeCompare(b, 'ru'))) {
      const o = el('option');
      o.value = label;
      datalist.append(o);
    }
    f.append(datalist);
    if (!this.items) f.append(el('p', 'op-note', 'Загружаем номенклатуру для выбора позиций...'));
    const tbl = el('table', 'op-table nm-lines sd-lines');
    const thead = el('thead'),
      htr = el('tr');
    for (const c of this.columns(t, true)) {
      const th = el('th', '', c);
      th.scope = 'col';
      htr.append(th);
    }
    thead.append(htr);
    const tbody = el('tbody');
    tbl.append(thead, tbody);
    const wrap = el('div', 'inventory-table nm-lines-wrap');
    wrap.append(tbl);
    const totals = el('div');
    const drawTotals = () => totals.replaceChildren(this.totals(d, e.doc));
    const input = (value: string, label: string, testId: string, on: (v: string) => void) => {
      const i = el('input');
      i.value = value;
      i.inputMode = 'decimal';
      i.setAttribute('aria-label', label);
      i.dataset.testid = testId;
      i.addEventListener('input', () => {
        e.dirty = true;
        on(i.value);
      });
      return i;
    };
    const drawLines = () => {
      tbody.replaceChildren();
      d.lines.forEach((l: LineDraft, n) => {
        const tr = el('tr');
        tr.dataset.testid = 'sd-line';
        const name = el('input');
        name.setAttribute('list', 'sd-items');
        name.setAttribute('aria-label', `Позиция, строка ${n + 1}`);
        name.dataset.testid = 'sd-line-item';
        name.value = l.item_id ? (l.num ? `${l.name} · ${l.num}` : l.name) : '';
        const unit = el('span', '', l.unit || '-');
        const price = el('span', '', '-');
        const diff = el('span', '', '-');
        const cells: Node[] = [el('span', '', String(n + 1)), name];
        if (t === 'processing') {
          const dir = el('select');
          dir.dataset.testid = 'sd-line-direction';
          dir.setAttribute('aria-label', `Движение, строка ${n + 1}`);
          for (const v of ['out', 'in'] as const) {
            const o = el('option', '', DIRECTION_LABELS[v]);
            o.value = v;
            dir.append(o);
          }
          dir.value = l.direction || 'out';
          l.direction = dir.value as 'in' | 'out';
          dir.addEventListener('change', () => {
            e.dirty = true;
            l.direction = dir.value as 'in' | 'out';
          });
          cells.push(dir);
        }
        const derived = () => {
          price.textContent = (() => {
            const p = unitPrice(l.amount, l.sum);
            return p === null ? '-' : moneyText(p);
          })();
          const v = inventoryDifference(l.amount, l.book_amount);
          diff.textContent = v === null ? '-' : amountText(v);
          diff.className = v?.startsWith('-') ? 'md-warn' : '';
          drawTotals();
        };
        cells.push(
          unit,
          input(
            l.amount,
            `${t === 'inventory' ? 'Фактический остаток' : 'Количество'}, строка ${n + 1}`,
            'sd-line-amount',
            (v) => {
              l.amount = v;
              derived();
            },
          ),
        );
        if (t === 'inventory')
          cells.push(
            el('span', '', l.book_amount === null ? '-' : amountText(l.book_amount)),
            diff,
          );
        if (t === 'incoming_invoice' || t === 'outgoing_invoice')
          cells.push(
            input(l.sum, `Сумма, строка ${n + 1}`, 'sd-line-sum', (v) => {
              l.sum = v;
              derived();
            }),
            price,
          );
        if (t !== 'incoming_invoice') cells.push(el('span', '', moneyText(l.cost_minor)));
        name.addEventListener('change', () => {
          const found = byLabel.get(name.value.trim());
          l.item_id = found?.id ?? '';
          l.name = found?.name ?? '';
          l.num = found?.num ?? '';
          l.unit = found?.unit ?? '';
          // Another item: the book amount and the cost of the old one do not apply.
          l.book_amount = null;
          l.cost_minor = null;
          name.setCustomValidity(found ? '' : 'Выберите позицию из списка');
          unit.textContent = l.unit || '-';
          e.dirty = true;
          derived();
        });
        cells.push(
          button(
            'Убрать',
            () => {
              d.lines.splice(n, 1);
              e.dirty = true;
              drawLines();
            },
            'button subtle',
            'sd-line-remove',
          ),
        );
        for (const c of cells) {
          const td = el('td');
          td.append(c);
          tr.append(td);
        }
        tbody.append(tr);
        derived();
      });
      drawTotals();
    };
    drawLines();
    const add = button(
      '+ Строка',
      () => {
        d.lines.push(blankLine(t === 'processing' ? 'in' : ''));
        e.dirty = true;
        drawLines();
        tbody.querySelector<HTMLInputElement>('tr:last-child input')?.focus();
      },
      'button subtle',
      'sd-line-add',
    );
    f.append(wrap, add, totals);
    if (t === 'inventory')
      f.append(
        el(
          'p',
          'op-note',
          'Как в iiko: укажите фактический остаток; расчётный остаток и разница считаются на дату документа после сохранения. Излишек приходуется, недостача списывается по средней себестоимости.',
        ),
      );
    if (t === 'processing')
      f.append(
        el(
          'p',
          'op-note',
          'Как в iiko: исходные товары списываются по средней себестоимости, их сумма делится между полученными пропорционально количеству.',
        ),
      );
    return f;
  }

  private async act(e: Editor, action: DocumentAction) {
    const d = e.draft;
    if (!d || e.busy) return;
    const doc = e.doc;
    if (action === 'delete' && !(await this.confirmDelete(d, doc))) return;
    let command: Record<string, unknown>;
    if (action === 'save' || (action === 'post' && doc?.status !== 'processed')) {
      const problem = draftProblem(d);
      if (problem) {
        e.error = problem;
        e.conflict = false;
        this.callbacks.changed();
        return;
      }
      command = saveCommand(d, action === 'post');
    } else if (!doc) return;
    else
      command = stateCommand(
        doc.id,
        doc.revision,
        action === 'delete' ? 'deleted' : action === 'post' ? 'processed' : 'new',
      );
    e.busy = true;
    e.error = '';
    e.conflict = false;
    this.callbacks.changed();
    const failed = await this.callbacks.execute(
      command,
      commandReason(d, doc?.number ?? null, action),
    );
    e.busy = false;
    this.stale();
    if (failed) {
      e.error = errorText(failed);
      e.conflict = isConflict(failed);
      this.callbacks.changed();
      return;
    }
    e.dirty = false;
    this.open(d.id);
  }

  // ------------------------------------------------------------- act of realization ----

  /** «Сформировать акт реализации»: one day (yesterday by default), store_sales_act_post. */
  private salesActDialog() {
    const box = dialog(
      'Сформировать акт реализации',
      'Как в iiko: акт реализации списывает со склада проданное за день по техкартам блюд, со склада места приготовления блюда. Питание персонала, маркетинг и удаление блюд со списанием уходят в автоматические акты списания. Обычно документы формируются ночью; здесь их можно сформировать сразу. Документы за сегодня ночью пересчитаются по всем продажам дня.',
      'sd-sales-dialog',
    );
    const now = today();
    let value = shiftDay(now, 1);
    let busy = false;
    const dayField = field(
      'День продаж',
      value,
      (v) => {
        value = v;
        refresh();
      },
      { type: 'date', id: 'sd-sales-day' },
    );
    const input = dayField.querySelector('input');
    if (input) {
      input.max = now;
      if (!this.canPast()) input.min = now;
    }
    const hint = el('p', 'op-note');
    hint.dataset.testid = 'sd-sales-hint';
    const error = el('div');
    const result = el('div', 'store-sales-result');
    result.dataset.testid = 'sd-sales-result';
    const run = button('Сформировать', () => void go(), 'button primary', 'sd-sales-run');
    const refresh = () => {
      const problem = salesDayProblem(value, today(), this.canPast());
      hint.textContent =
        problem === 'past' ? `День раньше сегодняшнего. ${SALES_PAST_HINT}` : (problem ?? '');
      hint.hidden = problem === null;
      run.disabled = busy || problem !== null;
    };
    const go = async () => {
      const asked = value;
      if (busy || salesDayProblem(asked, today(), this.canPast()) !== null) return;
      busy = true;
      run.textContent = 'Формируем...';
      error.replaceChildren();
      result.replaceChildren();
      refresh();
      const failed = await this.callbacks.execute(salesActCommand(asked), salesActReason(asked));
      busy = false;
      run.textContent = 'Сформировать';
      refresh();
      this.stale();
      this.redraw();
      if (failed) {
        const n = alert(
          failed instanceof ApiError && failed.reason === 'STORE_PAST_DATE'
            ? SALES_PAST_HINT
            : failed instanceof ApiError && failed.code === 'CONFLICT' && !failed.reason
              ? 'Этот запрос уже отправляли с другими данными. Закройте окно и сформируйте акт снова.'
              : message(failed),
        );
        n.dataset.testid = 'sd-sales-error';
        error.append(n);
        return;
      }
      this.drawSalesResult(result, salesActResult(this.callbacks.lastResult(), asked), asked, box);
    };
    refresh();
    const actions = el('div', 'nm-actions');
    actions.append(run);
    box.append(dayField, hint, error, actions, result);
  }

  private drawSalesResult(
    host: HTMLElement,
    r: SalesActResult | null,
    asked: string,
    box: HTMLDialogElement,
  ) {
    const head = el(
      'p',
      'notice',
      r
        ? salesActHeadline(r)
        : `Акт за ${dmy(asked)} сформирован. Откройте журнал документов, чтобы его проверить.`,
    );
    head.dataset.testid = 'sd-sales-headline';
    head.setAttribute('role', 'status');
    host.append(head);
    if (!r) return;
    if (r.documents.length) {
      // By store, as the documents lie in the journal: the act of realization, then the acts of
      // writeoff by account.
      const list = el('div', 'store-sales-documents');
      list.dataset.testid = 'sd-sales-documents';
      for (const g of salesActGroups(r, this.stores ?? [])) {
        const group = el('section', 'store-sales-group');
        group.dataset.testid = 'sd-sales-group';
        group.dataset.store = g.store_id;
        group.append(el('h3', '', g.name));
        const ul = el('ul');
        for (const d of g.documents) {
          const li = el('li');
          li.dataset.testid = 'sd-sales-document';
          li.append(el('span', '', salesDocumentText(d)));
          if (d.status === 'processed') {
            const open = button(
              'Открыть',
              () => {
                box.close();
                this.open(d.id);
              },
              'button subtle',
              'sd-sales-open',
            );
            open.dataset.id = d.id;
            li.append(' ', open);
          }
          ul.append(li);
        }
        group.append(ul);
        list.append(group);
      }
      host.append(list);
    }
    if (r.warnings.length || r.item_warnings.length) {
      host.append(
        el(
          'p',
          'op-note',
          'Как в iiko: эти продажи не списаны со склада. Свяжите позицию меню с блюдом в «Меню и блюда» или заполните техкарту, затем сформируйте акт снова.',
        ),
      );
      const list = el('ul', 'store-sales-warnings');
      list.dataset.testid = 'sd-sales-warnings';
      for (const w of r.warnings) list.append(el('li', 'md-warn', salesWarningText(w)));
      for (const w of r.item_warnings)
        list.append(
          el(
            'li',
            'md-warn',
            `Списано не полностью: ${w.name} (${SALES_ITEM_WARNING_LABELS[w.code] ?? 'проверьте техкарту'})`,
          ),
        );
      host.append(list);
    }
  }

  // ------------------------------------------------------------ opening balances ----

  /**
   * «Ввод остатков из iiko»: the report «Остатки на складах» (.xlsx or .csv) of one store read in
   * the browser, matched to the nomenclature, and created as draft приходные накладные (500
   * lines each) that the manager checks and posts in the editor.
   */
  private openingDialog() {
    const box = dialog(
      'Ввод остатков из iiko',
      'Как в iiko: остатки вводятся документом. Выгрузите в iiko отчёт «Остатки на складах» по складу на нужную дату и время (Excel .xlsx или CSV) и загрузите его здесь. Кабинет создаст черновик приходной накладной: проверьте его и проведите.',
      'sd-opening-dialog',
      true,
    );
    const s = {
      store_id: defaultStore(this.stores ?? []),
      date_at: almatyMoment(),
      file: '',
      table: null as string[][] | null,
      preview: null as OpeningPreview | null,
      error: '',
      filter: '' as OpeningStatus | '',
      busy: false,
      /** Ids of the drafts of this preview and the ones already created. */
      ids: [] as string[],
      done: [] as { id: string; number: string }[],
    };
    const fresh = () => {
      s.ids = [];
      s.done = [];
    };
    const compute = () => {
      s.preview = null;
      s.error = '';
      fresh();
      if (!s.table) return;
      if (!this.items) {
        s.error = 'Номенклатура ещё загружается. Подождите и выберите файл снова.';
        return;
      }
      try {
        const name = this.stores?.find((x) => x.id === s.store_id)?.name ?? '';
        s.preview = openingPreview(openingTable(s.table, name), this.items.items);
      } catch (e) {
        s.error = e instanceof Error ? e.message : 'Файл не читается.';
      }
    };
    const grid = el('div', 'form-grid');
    const fileWrap = el('label', 'field');
    fileWrap.append(el('span', 'field-label', 'Файл отчёта (.xlsx или .csv)'));
    const fileInput = el('input');
    fileInput.type = 'file';
    fileInput.accept =
      '.xlsx,.csv,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    fileInput.dataset.testid = 'sd-opening-file';
    fileInput.id = 'sd-opening-file';
    fileWrap.append(fileInput);
    grid.append(
      select(
        'Склад',
        s.store_id,
        [
          { value: '', label: 'Выберите склад' },
          ...storeChoices(this.stores ?? []).map((x) => ({ value: x.id, label: x.name })),
        ],
        (v) => {
          s.store_id = v;
          compute();
          draw();
        },
        'sd-opening-store',
      ),
      field(
        'Дата и время остатков',
        s.date_at,
        (v) => {
          s.date_at = v;
          fresh();
          draw();
        },
        {
          type: 'datetime-local',
          id: 'sd-opening-date',
          hint: 'Как в iiko: остатки на этот момент. Документы после него лягут сверху.',
        },
      ),
      fileWrap,
    );
    const content = el('div', 'store-opening');
    const footer = el('div', 'nm-actions');
    box.append(grid, content, footer);
    fileInput.addEventListener('change', () => {
      const f = fileInput.files?.[0];
      if (!f) return;
      s.file = f.name;
      s.table = null;
      s.busy = true;
      compute();
      draw();
      f.arrayBuffer()
        .then((buffer) => readTable(new Uint8Array(buffer)))
        .then(
          (table) => {
            s.busy = false;
            s.table = table;
            compute();
            draw();
          },
          (e: unknown) => {
            s.busy = false;
            s.error = e instanceof Error ? e.message : 'Файл не читается.';
            draw();
          },
        );
    });

    const draw = () => {
      content.replaceChildren();
      footer.replaceChildren();
      const blocked = Boolean(s.date_at) && pastBlocked(null, s.date_at, today(), this.canPast());
      if (blocked) {
        const n = el(
          'p',
          'op-note',
          `Дата раньше сегодняшнего дня. ${this.callbacks.rights('store_docs.write_past') ?? PAST_HINT}`,
        );
        n.dataset.testid = 'sd-opening-past-hint';
        content.append(n);
      }
      if (s.busy && !s.table) content.append(el('p', 'op-note', 'Читаем файл...'));
      if (s.error) {
        const n = alert(s.error);
        n.dataset.testid = 'sd-opening-error';
        content.append(n);
      }
      const p = s.preview;
      if (p) this.drawOpeningPreview(content, p, s, draw);
      if (s.done.length) {
        const ok = el('div', 'notice');
        ok.dataset.testid = 'sd-opening-result';
        ok.setAttribute('role', 'status');
        ok.append(
          el(
            'p',
            '',
            s.done.length === 1
              ? 'Создан черновик приходной накладной. Проверьте его и проведите.'
              : `Создано черновиков приходной накладной: ${s.done.length}. Проверьте их и проведите.`,
          ),
        );
        for (const d of s.done) {
          const open = button(
            `Открыть: Приходная накладная${d.number ? ` № ${d.number}` : ''}`,
            () => {
              box.close();
              this.open(d.id);
            },
            'button subtle',
            'sd-opening-open',
          );
          open.dataset.id = d.id;
          ok.append(open, ' ');
        }
        content.append(ok);
      }
      if (!p) return;
      const left = p.parts - s.done.length;
      const create = button(
        s.busy
          ? 'Создаём...'
          : p.parts > 1
            ? s.done.length
              ? `Создать оставшиеся документы (${left})`
              : `Создать документы (${p.parts})`
            : 'Создать документ',
        () => void createAll(),
        'button primary',
        'sd-opening-create',
      );
      create.disabled =
        s.busy || blocked || !s.store_id || p.counts.matched === 0 || left <= 0 || !s.date_at;
      footer.append(create);
    };

    const createAll = async () => {
      const p = s.preview;
      if (!p || s.busy || !s.store_id) return;
      while (s.ids.length < p.parts) s.ids.push(crypto.randomUUID());
      const commands = openingCommands(p, {
        store_id: s.store_id,
        date_at: s.date_at,
        file: s.file,
        ids: s.ids,
      });
      s.busy = true;
      s.error = '';
      draw();
      for (const [n, command] of commands.entries()) {
        if (s.done.some((d) => d.id === command.id)) continue;
        const failed = await this.callbacks.execute(
          command,
          openingReason(s.file, n, commands.length),
        );
        if (failed) {
          s.error =
            (commands.length > 1 ? `Часть ${n + 1} из ${commands.length} не создана. ` : '') +
            errorText(failed);
          break;
        }
        s.done.push({ id: command.id, number: savedNumber(this.callbacks.lastResult()) });
      }
      s.busy = false;
      this.stale();
      this.redraw();
      draw();
    };
    draw();
  }

  private drawOpeningPreview(
    host: HTMLElement,
    p: OpeningPreview,
    s: { filter: OpeningStatus | '' },
    draw: () => void,
  ) {
    const total = el('div', 'md-summary');
    total.dataset.testid = 'sd-opening-summary';
    const item = (title: string, value: string, warn = false) => {
      const i = el('div', 'md-summary-item');
      i.append(el('strong', '', title), el('span', warn ? 'md-warn' : '', value));
      total.append(i);
    };
    item('Строк в отчёте', String(p.rows.length));
    item('Найдено', String(p.counts.matched));
    item('Не найдено', String(p.counts.unmatched), p.counts.unmatched > 0);
    item('Нулевые', String(p.counts.zero));
    if (p.counts.negative) item('В минусе', String(p.counts.negative), true);
    if (p.counts.invalid) item('Ошибки в строках', String(p.counts.invalid), true);
    item('Сумма', moneyText(p.sum_minor));
    host.append(total);
    const note = (text: string, testId: string) => {
      const n = el('p', 'op-note', text);
      n.dataset.testid = testId;
      host.append(n);
    };
    if (p.other_store)
      note(
        `Строки других складов пропущены: ${p.other_store} (${p.other_store_names.join(', ')}). Для них выберите свой склад и загрузите файл ещё раз.`,
        'sd-opening-other',
      );
    if (p.no_sum)
      note(
        'В отчёте нет колонки «Сумма»: позиции придут с нулевой себестоимостью. Лучше выгрузить отчёт с суммой.',
        'sd-opening-nosum',
      );
    if (p.parts > 1)
      note(
        `Найдено больше ${OPENING_LINES_MAX} позиций: документ разделится на черновики приходной накладной по ${OPENING_LINES_MAX} строк, всего ${p.parts}.`,
        'sd-opening-split',
      );
    if (p.counts.unmatched || p.counts.invalid)
      note(
        'Ненайденные позиции и строки с ошибками в документ не попадут. Заведите позиции в «Номенклатуре» или исправьте артикул и загрузите файл снова.',
        'sd-opening-unmatched',
      );
    if (p.counts.negative)
      note(
        'Остаток в минусе приходом не вводится: проверьте эти позиции в iiko и при необходимости проведите инвентаризацию.',
        'sd-opening-negative',
      );
    const filters = el('div', 'inventory-filters');
    filters.append(
      select(
        'Показать',
        s.filter,
        [
          { value: '', label: 'Все строки' },
          ...(Object.keys(OPENING_STATUS_LABELS) as OpeningStatus[]).map((k) => ({
            value: k,
            label: `${OPENING_STATUS_LABELS[k]}: ${p.counts[k]}`,
          })),
        ],
        (v) => {
          s.filter = v as OpeningStatus | '';
          draw();
        },
        'sd-opening-filter',
      ),
    );
    host.append(filters);
    const rows = p.rows.filter((r) => !s.filter || r.status === s.filter);
    const status = (r: (typeof rows)[number]) => {
      const b = el(
        'span',
        'op-badge' + (r.status === 'matched' ? ' good' : r.status === 'zero' ? '' : ' bad'),
        OPENING_STATUS_LABELS[r.status],
      );
      const cell = el('span');
      cell.append(b);
      if (r.note) cell.append(' ', el('small', 'muted', r.note));
      return cell;
    };
    host.append(
      table(
        [
          'Строка',
          'Артикул',
          'Наименование в iiko',
          'Количество',
          'Ед. изм.',
          'Сумма',
          'Позиция в номенклатуре',
          'Статус',
        ],
        rows
          .slice(0, OPENING_SHOWN)
          .map((r) => [
            String(r.line),
            r.article || r.code || '-',
            r.name || '-',
            r.amount === null ? r.amount_text : amountText(r.amount),
            r.unit || '-',
            r.sum_minor === null ? (r.sum_text ? r.sum_text : '-') : moneyText(r.sum_minor),
            r.item ? `${r.item.name}${r.item.num ? ' · ' + r.item.num : ''}` : '-',
            status(r),
          ]),
        'sd-opening-rows',
        'Строк нет.',
      ),
    );
    if (rows.length > OPENING_SHOWN)
      note(
        `Показаны первые ${OPENING_SHOWN} строк из ${rows.length}. В документ войдут все найденные.`,
        'sd-opening-more',
      );
  }

  private confirmDelete(d: DocumentDraft, doc: StoreDocument | null): Promise<boolean> {
    return new Promise((resolve) => {
      const box = dialog(
        `Удалить: ${doc ? documentTitle(doc) : DOCUMENT_TYPE_LABELS[d.document_type]}?`,
        doc?.status === 'processed'
          ? 'Как в iiko: документ перестанет действовать, остатки после его даты пересчитаются. Удалённый документ можно вернуть в черновик.'
          : 'Удалённый документ можно вернуть в черновик.',
        'sd-delete-dialog',
      );
      let answer = false;
      const actions = el('div', 'nm-actions');
      actions.append(
        button('Отмена', () => box.close(), 'button subtle', 'sd-delete-cancel'),
        button(
          'Удалить',
          () => {
            answer = true;
            box.close();
          },
          'button primary',
          'sd-delete-confirm',
        ),
      );
      box.append(actions);
      box.addEventListener('close', () => resolve(answer), { once: true });
    });
  }
}
