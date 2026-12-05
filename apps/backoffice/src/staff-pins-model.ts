/**
 * «ПИН для кассы» and «Состав кассы» in the cabinet («Сотрудники и ПИН из кабинета», stage 5
 * «Персонал», owner 05.12.2026, cloud 097; docs/operations/backoffice-staff.md). Pure functions
 * over GET .../ops/staff-roster?delivery=status and the commands staff_pin_set / staff_pin_clear.
 * Used only while the server reports capabilities.staff_roster; without it nothing here runs.
 *
 * The PIN typed in the card goes into exactly one request (OperationsModel.executeSecret): it is
 * never kept in the session storage, the draft, an answer or a message.
 */
type Data = Record<string, unknown>;
export const STAFF_PIN_PERMISSION = 'staff.pin';
export const STAFF_PIN_SECTION = 'ПИН для кассы';
export const STAFF_ROSTER_SECTION = 'Состав кассы';
/** The reason of the envelope (the person does not type one: the action says it). */
export const STAFF_PIN_REASONS = Object.freeze({
  set: 'ПИН для кассы задан в кабинете',
  change: 'ПИН для кассы сменён в кабинете',
  clear: 'ПИН для кассы сброшен в кабинете',
});
/** The edge reasons of a rejected roster, in words (others: the code as it came). */
export const ROSTER_REJECTIONS: Readonly<Record<string, string>> = Object.freeze({
  SCHEMA_UNSUPPORTED: 'сервер точки не знает этот формат состава, его нужно обновить',
  INVALID_ROSTER: 'состав не прошёл проверку на сервере точки',
  VERSION_NOT_NEWER: 'на кассе уже более новый состав',
  PIN_CONFLICT: 'один из ПИН уже занят на кассе сотрудником, заведённым вручную. Смените этот ПИН',
  ACCOUNT_REVOKED: 'учётная запись сотрудника на кассе отключена оператором и не включается снова',
});

export type StaffRosterState = 'none' | 'published' | 'delivered' | 'applied' | 'rejected';
export type StaffRosterStatus = {
  version: number | null;
  created_at: string | null;
  staff_count: number;
  pins_in_roster: number;
  delivery: {
    state: StaffRosterState;
    reason: string | null;
    delivered_at: string | null;
    recorded_at: string | null;
    applied_version: number | null;
    applied_at: string | null;
  };
  pins: { employee_id: string; pin_set: boolean; changed_at: string }[];
  can_edit: boolean;
};

const STATES: readonly StaffRosterState[] = [
  'none',
  'published',
  'delivered',
  'applied',
  'rejected',
];
const text = (v: unknown) => (typeof v === 'string' ? v : null);
const num = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) ? v : null);

/** The status answer of `branch`, or an Error («INVALID_RESPONSE») for anything else. */
export function staffRosterStatus(value: unknown, branch: string): StaffRosterStatus {
  const o = (value ?? {}) as Data;
  const d = (o['delivery'] ?? {}) as Data;
  if (
    o['branch_id'] !== branch ||
    typeof d !== 'object' ||
    !STATES.includes(d['state'] as StaffRosterState) ||
    !Array.isArray(o['pins'])
  )
    throw new Error('INVALID_RESPONSE');
  return {
    version: num(o['version']),
    created_at: text(o['created_at']),
    staff_count: num(o['staff_count']) ?? 0,
    pins_in_roster: num(o['pins_in_roster']) ?? 0,
    delivery: {
      state: d['state'] as StaffRosterState,
      reason: text(d['reason']),
      delivered_at: text(d['delivered_at']),
      recorded_at: text(d['recorded_at']),
      applied_version: num(d['applied_version']),
      applied_at: text(d['applied_at']),
    },
    pins: (o['pins'] as Data[])
      .filter((p) => typeof p?.['employee_id'] === 'string')
      .map((p) => ({
        employee_id: String(p['employee_id']).toLowerCase(),
        pin_set: p['pin_set'] === true,
        changed_at: String(p['changed_at'] ?? ''),
      })),
    can_edit: o['can_edit'] === true,
  };
}

/** «12.05 14:30» in Almaty. */
export function almatyMoment(iso: string | null) {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const parts = new Intl.DateTimeFormat('ru-RU', {
    timeZone: 'Asia/Almaty',
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).format(date);
  return parts.replace(',', '');
}

/** Whether a PIN is set for the card, in words. */
export function pinState(status: StaffRosterStatus | null, employee: string) {
  const row = status?.pins.find((p) => p.employee_id === employee.toLowerCase());
  return row?.pin_set ? 'задан' : 'не задан';
}
export const hasPin = (status: StaffRosterStatus | null, employee: string) =>
  status?.pins.some((p) => p.employee_id === employee.toLowerCase() && p.pin_set) === true;

/** «Состав кассы» in one line: the version and what the cash desk did with it. */
export function rosterLine(status: StaffRosterStatus) {
  const d = status.delivery;
  if (status.version === null || d.state === 'none')
    return 'Состав ещё не отправлялся на кассу: он появится, когда у сотрудника с доступом к кассе изменится карточка или ПИН.';
  const head = `Версия ${status.version}: ${status.staff_count} чел. с доступом к кассе, ПИН задан у ${status.pins_in_roster}.`;
  if (d.state === 'applied') return `${head} На кассе с ${almatyMoment(d.applied_at)}.`;
  if (d.state === 'rejected') {
    const why = d.reason ? (ROSTER_REJECTIONS[d.reason] ?? d.reason) : 'причина не указана';
    const older =
      d.applied_version !== null ? ` На кассе остаётся версия ${d.applied_version}.` : '';
    return `${head} Касса не приняла состав: ${why}.${older}`;
  }
  const older =
    d.applied_version !== null
      ? ` Сейчас на кассе версия ${d.applied_version} с ${almatyMoment(d.applied_at)}.`
      : '';
  return `${head} Ждёт кассу${d.state === 'delivered' ? ': сервер точки уже забрал состав' : ''}.${older}`;
}

/**
 * The checks of the PIN form, in words: 4 digits, typed twice the same. null when it is fine.
 * The text never repeats the PIN.
 */
export function pinProblem(pin: string, again: string): string | null {
  if (!/^[0-9]{4}$/.test(pin)) return 'ПИН - ровно 4 цифры.';
  if (pin !== again) return 'ПИН и подтверждение не совпадают.';
  return null;
}
/** Only digits, at most 4, from whatever was typed or pasted. */
export const pinDigits = (value: string) => value.replace(/[^0-9]/g, '').slice(0, 4);

/** May this card have a PIN: working, not removed, with access to the cash desk. */
export function pinAllowed(payload: Data) {
  return (
    payload['active'] === true &&
    payload['deleted'] !== true &&
    (payload['pos_access'] === 'cashier' || payload['pos_access'] === 'shift_manager')
  );
}

export const pinSetCommand = (employee_id: string, pin: string) => ({
  type: 'staff_pin_set',
  employee_id,
  pin,
});
export const pinClearCommand = (employee_id: string) => ({
  type: 'staff_pin_clear',
  employee_id,
});
/** The notice after a command that went through (never the PIN). */
export function pinDone(kind: 'set' | 'change' | 'clear') {
  return kind === 'clear'
    ? 'ПИН сброшен. Касса получит новый состав сама.'
    : 'ПИН сохранён. Касса получит новый состав сама: обычно за минуту, если сервер точки на связи.';
}
