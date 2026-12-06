import { ApiError, type Request } from './api.js';
import { today } from './finance-model.js';
import type { StaffMeals, StatementLine } from './workforce-pay-model.js';
export { today, money, minor, csv } from './finance-model.js';
export type WorkRecord = {
  id: string;
  kind: 'plan' | 'time' | 'rate' | 'bonus' | 'payroll' | 'pay_scheme' | 'payment' | 'meal_match';
  revision: number;
  payload: Record<string, unknown>;
};
export type EmployeeRecord = {
  id: string;
  revision: number;
  payload: {
    name: string;
    role: string;
    active: boolean;
    note: string;
    deleted?: true;
    position?: string;
    employment_status?: 'working' | 'inactive' | 'unknown';
  };
};
export type WorkforceSnapshot = {
  branch_id: string;
  month: string;
  role: string;
  employees: EmployeeRecord[];
  records: WorkRecord[];
  unresolved_events: number;
  source_status: string;
  period: { closed: boolean; revision: number; snapshot: unknown };
  calculation: {
    payroll?: {
      id: string;
      employee_id: string;
      status: string;
      base_minor: string;
      bonus_minor: string;
      additions_minor: string;
      deductions_minor: string;
      total_minor: string;
      source_net_minor: string | null;
    }[];
    lines: {
      employee_id: string;
      seconds: number;
      night_seconds: number;
      unknown_clock_seconds?: number;
      base_minor: string;
      bonus_minor: string;
      total_minor: string;
    }[];
    total_minor: string;
    issues: { employee_id: string; code: string; record_id: string }[];
    /** «Ведомость» (cloud 099): accrued, withheld, paid and to pay per person. */
    statement?: StatementLine[];
    /** Staff meals of the month (cloud 099), null when this cloud cannot read them. */
    meals?: StaffMeals | null;
  };
  /** Cloud 099: pay schemes of positions, payments and meal matches. Absent before 099. */
  pay_ready?: boolean;
  /** Cloud 099 and the read of cloud_pos_sales: the «Питание персонала» block. */
  meals_ready?: boolean;
  events: WorkEvent[];
  /** «Явки с кассы» (cloud 098): this cloud stores cash desk marks. Absent before 098. */
  pos_attendance?: boolean;
  /** Marks of the month whose cash desk account is no employee card (cloud 098). */
  pos_unknown_marks?: PosUnknownMark[];
  pos_unknown_truncated?: boolean;
  audit: {
    id: string;
    action: string;
    actor_id: string;
    author?: string;
    reason: string;
    created_at: string;
    before_value: unknown;
    after_value: unknown;
  }[];
  audit_limit: number;
};
/** A workforce event (bo_workforce_events): an imported device mark or a cash desk mark. */
export type WorkEvent = {
  id: string;
  employee_id: string;
  occurred_at: string;
  direction: string;
  source?: string;
  /** Source `pos` (cloud 098): attendance_id, personal_shift_id, staff_id, closed_by_staff_id. */
  payload?: Record<string, unknown>;
};
export type PosUnknownMark = {
  attendance_id: string;
  staff_id: string;
  direction: 'in' | 'out';
  occurred_at: string;
  personal_shift_id: string;
  terminal_id: string;
  closed_by_staff_id: string | null;
};
/** Source of the workforce events made from cash desk marks (backoffice-core workforce.ts). */
export const POS_SOURCE = 'pos';
export type MarkIssue = 'open' | 'missing_in' | 'repeated' | 'too_long' | 'unknown';
/** One proposal of the time sheet from unresolved marks (attendanceProposals). */
export type MarkProposal = {
  key: string;
  employee_id: string;
  /** Working date (Asia/Almaty) of the first mark: the date of the time sheet entry. */
  date: string;
  /** `pos` for the cash desk, else the import source. */
  source: string;
  events: { id: string; direction: string; occurred_at: string; closed_by: boolean }[];
  /** Paid intervals in whole seconds, ready for WorkTime; empty when there is an issue. */
  intervals: { start: string; end: string }[];
  issue: MarkIssue | null;
  /** The close of a cash desk shift was made by a shift manager, not by the person. */
  closed_by: boolean;
  /** A time sheet entry of that person and date that is not voided (edit it, never a second). */
  existing: string | null;
};
const DAY = 86400000;
/** An instant in whole seconds (the time sheet takes no fractions). */
const second = (value: string) =>
  new Date(Math.floor(Date.parse(value) / 1000) * 1000).toISOString().replace('.000Z', 'Z');
/** Pairs in/out into intervals in order; the first problem found is the issue. */
function pairMarks(events: MarkProposal['events']) {
  const intervals: { start: string; end: string }[] = [];
  let start: string | null = null,
    issue: MarkIssue | null = null;
  for (const e of events) {
    if (e.direction === 'unknown') issue ??= 'unknown';
    else if (e.direction === 'in' || e.direction === 'break_end') {
      if (start) issue ??= 'repeated';
      else start = e.occurred_at;
    } else if (!start) issue ??= 'missing_in';
    else {
      const span = Date.parse(e.occurred_at) - Date.parse(start);
      if (span <= 0 || span > DAY) issue ??= 'too_long';
      else intervals.push({ start: second(start), end: second(e.occurred_at) });
      start = null;
    }
  }
  if (start) issue ??= 'open';
  if (intervals.reduce((n, s) => n + Date.parse(s.end) - Date.parse(s.start), 0) > DAY)
    issue ??= 'too_long';
  return { intervals: issue ? [] : intervals, issue };
}
/**
 * «Явки с кассы»: the marks of `month` not yet in an approved time sheet entry, as proposals for
 * the manager to confirm or correct with a reason. A cash desk mark pairs with the other mark of
 * its personal shift (payload.personal_shift_id); other marks pair in time order per person and
 * working date. Only unambiguous pairs propose intervals; anything else is an issue the manager
 * resolves by hand. Nothing is ever approved here.
 */
export function attendanceProposals(
  events: readonly WorkEvent[],
  records: readonly WorkRecord[],
  month: string,
): MarkProposal[] {
  const time = records.filter((r) => r.kind === 'time' && !r.payload['deleted']);
  const linked = new Set(
    time
      .filter((r) => r.payload['status'] === 'approved')
      .flatMap((r) => (r.payload['source_event_ids'] as string[] | undefined) ?? []),
  );
  const groups = new Map<string, WorkEvent[]>();
  for (const e of events) {
    if (linked.has(e.id) || !Number.isFinite(Date.parse(e.occurred_at))) continue;
    const source = e.source ?? '';
    const shift = e.payload?.['personal_shift_id'];
    const key =
      source === POS_SOURCE && typeof shift === 'string'
        ? `pos:${shift}`
        : `${source}:${e.employee_id}:${localDateTime(e.occurred_at).slice(0, 10)}`;
    groups.set(key, [...(groups.get(key) ?? []), e]);
  }
  const out: MarkProposal[] = [];
  for (const [key, list] of groups) {
    const sorted = [...list].sort(
      (a, b) => Date.parse(a.occurred_at) - Date.parse(b.occurred_at) || a.id.localeCompare(b.id),
    );
    const first = sorted[0]!;
    const date = localDateTime(first.occurred_at).slice(0, 10);
    if (date.slice(0, 7) !== month.slice(0, 7)) continue;
    const marks = sorted.map((e) => ({
      id: e.id,
      direction: e.direction,
      occurred_at: e.occurred_at,
      closed_by: typeof e.payload?.['closed_by_staff_id'] === 'string',
    }));
    const { intervals, issue } = pairMarks(marks);
    const existing = time.find(
      (r) =>
        r.payload['employee_id'] === first.employee_id &&
        r.payload['date'] === date &&
        r.payload['status'] !== 'voided',
    );
    out.push({
      key,
      employee_id: first.employee_id,
      date,
      source: first.source ?? '',
      events: marks,
      intervals,
      issue,
      closed_by: marks.some((m) => m.closed_by),
      existing: existing?.id ?? null,
    });
  }
  return out.sort(
    (a, b) =>
      Date.parse(a.events[0]!.occurred_at) - Date.parse(b.events[0]!.occurred_at) ||
      a.key.localeCompare(b.key),
  );
}
/** What a mark is, in words. */
export const MARK_DIRECTIONS: Record<string, string> = {
  in: 'приход',
  out: 'уход',
  break_start: 'начало перерыва',
  break_end: 'конец перерыва',
  unknown: 'отметка',
};
export const MARK_ISSUES: Record<MarkIssue, string> = {
  open: 'Нет ухода: смена на кассе ещё открыта',
  missing_in: 'Нет прихода',
  repeated: 'Повторный приход без ухода',
  too_long: 'Интервал дольше суток',
  unknown: 'Тип отметки не определён',
};
/** Where a mark came from: the cash desk (cloud 098) or an imported device. */
export const markSource = (source: string) => (source === POS_SOURCE ? 'с кассы' : 'с устройства');
/** Asia/Almaty time with seconds, «(+1 день)» when it is after `date`. */
export function markTime(value: string, date: string) {
  const local = new Date(Date.parse(value) + 5 * 3600000).toISOString();
  return local.slice(11, 19) + (local.slice(0, 10) > date ? ' (+1 день)' : '');
}
/** «приход 09:00:12, уход 17:30:05, с кассы, закрыл менеджер смены». */
export function markLine(p: MarkProposal) {
  return [
    ...p.events.map(
      (e) => `${MARK_DIRECTIONS[e.direction] ?? 'отметка'} ${markTime(e.occurred_at, p.date)}`,
    ),
    markSource(p.source),
    ...(p.closed_by ? ['закрыл менеджер смены'] : []),
  ].join(', ');
}
/** The editor text of intervals («09:00-17:30», one per line), as the time editor reads it. */
export const intervalsText = (intervals: readonly { start: string; end: string }[]) =>
  intervals
    .map((s) => `${localDateTime(s.start).slice(11)}-${localDateTime(s.end).slice(11)}`)
    .join('\n');
type Pending = {
  actor: string;
  branch: string;
  body: { request_id: string; reason: string; command: Record<string, unknown> };
};
export function hours(seconds: number) {
  return `${Math.floor(seconds / 3600)} ч ${Math.floor((seconds % 3600) / 60)} мин`;
}
export function localDateTime(value: string) {
  return new Date(Date.parse(value) + 5 * 3600000).toISOString().slice(0, 16);
}
export function intervalSeconds(intervals: { start: string; end: string }[]) {
  return intervals.reduce((n, p) => n + (Date.parse(p.end) - Date.parse(p.start)) / 1000, 0);
}
export class WorkforceModel {
  actor = '';
  branch = '';
  month = today().slice(0, 7) + '-01';
  data: WorkforceSnapshot | null = null;
  pending: Pending | null = null;
  busy = false;
  error = '';
  notice = '';
  lastEntryId = '';
  private generation = 0;
  private storageBroken = false;
  constructor(
    private api: (path: string, request?: Request) => Promise<unknown>,
    private storage: Storage,
    private changed: () => void,
  ) {}
  private key() {
    return 'pickchick.workforce.v1:' + this.actor;
  }
  clear() {
    this.generation++;
    this.actor = '';
    this.branch = '';
    this.pending = null;
    this.data = null;
    this.busy = false;
    this.error = '';
    this.notice = '';
    this.lastEntryId = '';
    this.storageBroken = false;
  }
  async scope(actor: string, branch: string) {
    if (this.actor === actor && this.branch === branch) return;
    if (this.pending && this.actor === actor) {
      this.error = 'Сначала проверьте результат отправленной операции.';
      this.changed();
      return;
    }
    this.clear();
    this.actor = actor;
    this.branch = branch;
    try {
      const raw = this.storage.getItem(this.key());
      if (raw) {
        const p = JSON.parse(raw) as Pending;
        if (
          p.actor !== actor ||
          !/^[-a-f0-9]{36}$/.test(p.branch) ||
          !p.body?.request_id ||
          !p.body.command
        )
          throw Error();
        this.pending = p;
      }
    } catch {
      this.storageBroken = true;
      this.error =
        'Журнал восстановления недоступен. Новые записи заблокированы; обратитесь к администратору.';
    }
    await this.load();
  }
  async load() {
    if (!this.actor || this.busy) return;
    if (this.data?.month !== this.month) this.data = null;
    const generation = this.generation;
    this.busy = true;
    this.changed();
    try {
      const d = (await this.api(
        `branches/${this.branch}/workforce?month=${this.month}`,
      )) as WorkforceSnapshot;
      if (
        !d ||
        d.branch_id !== this.branch ||
        d.month !== this.month ||
        !['manager', 'analyst'].includes(d.role) ||
        !Array.isArray(d.records) ||
        !Array.isArray(d.employees) ||
        !Array.isArray(d.audit) ||
        !d.calculation ||
        !d.period
      )
        throw new ApiError('INVALID_RESPONSE');
      if (generation === this.generation) {
        this.data = d;
        if (!this.storageBroken) this.error = '';
      }
    } catch (e) {
      if (generation === this.generation) {
        this.data = null;
        // Audit F05 (with the fixes): a failed read is not an unconfirmed write.
        this.error = this.fixes() ? this.readError(e) : this.explain(e);
      }
    } finally {
      if (generation === this.generation) {
        this.busy = false;
        this.changed();
      }
    }
  }
  private explain(e: unknown) {
    if (
      e instanceof ApiError &&
      e.code === 'NOT_READY' &&
      this.pending?.body.command['type'] === 'delete'
    )
      return 'У сотрудника есть связанные записи. Сначала удалите ошибочные графики, явки, ставки и премии. При наличии кассовых смен или отметок устройства сделайте сотрудника неактивным.';
    if (e instanceof ApiError)
      return (
        (
          {
            CONFLICT: 'Запись уже изменена или месяц закрыт. Обновите данные и проверьте период.',
            FORBIDDEN: 'Для записи нужны права управляющего этой точки.',
            UNAUTHORIZED: 'Войдите в кабинет заново.',
            NOT_READY:
              'Закрыть табель можно после конца месяца. Разберите отмеченные ошибки, ставки и явки.',
            INVALID_REQUEST:
              'Проверьте сотрудника, даты и интервалы. Явка не может содержать будущие часы или пересечения.',
            SERVICE_UNAVAILABLE: 'Раздел смен временно недоступен.',
            NOT_FOUND: 'Запись не найдена. Обновите журнал.',
          } as Record<string, string>
        )[e.code] ?? 'Ответ сервера не подтверждён. Повторите проверку результата.'
      );
    return e instanceof Error ? e.message : 'Не удалось выполнить операцию.';
  }
  private readError(e: unknown) {
    const code = e instanceof ApiError ? e.code : '';
    if (code === 'NETWORK')
      return 'Нет связи с сервером. Проверьте интернет и нажмите «Повторить загрузку».';
    if (code === 'FORBIDDEN') return 'Нет доступа к графику и табелю этой точки.';
    if (code === 'INVALID_RESPONSE')
      return 'Ответ сервера не прошёл проверку. Обновите страницу и повторите загрузку.';
    return this.explain(e);
  }
  /** Lane bo-ui audit fixes (app.ts sets it from OperationsModel.fixes). */
  fixes: () => boolean = () => false;
  /** The signed-in role may change the schedule, time sheet and payroll (manager grant). */
  get roleWrites() {
    return this.data?.role === 'manager';
  }
  get writable() {
    return this.roleWrites && !this.busy && !this.pending && !this.storageBroken;
  }
  async send(command: Record<string, unknown>, reason: string) {
    if (!this.writable) return false;
    const p = {
      actor: this.actor,
      branch: this.branch,
      body: { request_id: crypto.randomUUID(), reason, command },
    };
    try {
      this.storage.setItem(this.key(), JSON.stringify(p));
      if (this.storage.getItem(this.key()) !== JSON.stringify(p)) throw Error();
    } catch {
      this.storageBroken = true;
      this.error = 'Браузер не сохранил запрос. Он не отправлен. Проверьте доступность хранилища.';
      this.changed();
      return false;
    }
    this.pending = p;
    return this.recover();
  }
  async recover() {
    if (!this.pending || this.busy) return false;
    const p = this.pending,
      generation = this.generation;
    this.busy = true;
    this.error = '';
    this.changed();
    let ok = false;
    try {
      const result = await this.api(
        `branches/${p.branch}/${p.body.command['type'] === 'employee' ? 'commands' : 'workforce/commands'}`,
        {
          method: 'POST',
          body:
            p.body.command['type'] === 'employee'
              ? { ...p.body, command: { ...p.body.command, type: 'save', kind: 'employee' } }
              : p.body,
        },
      );
      if (!result || typeof result !== 'object' || !('id' in result || 'month' in result))
        throw new ApiError('INVALID_RESPONSE');
      if (generation !== this.generation) return false;
      this.storage.removeItem(this.key());
      this.pending = null;
      if (['save', 'employee'].includes(String(p.body.command['type'])) && 'id' in result)
        this.lastEntryId = String(result.id);
      this.notice =
        p.body.command['type'] === 'delete'
          ? 'Запись удалена. История сохранена.'
          : 'Сохранено на сервере. История изменений обновлена.';
      ok = true;
    } catch (e) {
      if (generation === this.generation) {
        this.error = this.explain(e);
        // Expired access or a missing route cannot disprove an earlier committed
        // request whose reply was lost. Keep it for recovery after reauthentication.
        if (e instanceof ApiError && [400, 409].includes(e.status)) {
          try {
            this.storage.removeItem(this.key());
            this.pending = null;
          } catch {
            this.storageBroken = true;
          }
        }
      }
    } finally {
      if (generation === this.generation) {
        this.busy = false;
        this.changed();
      }
    }
    if (ok) await this.load();
    return ok;
  }
}
