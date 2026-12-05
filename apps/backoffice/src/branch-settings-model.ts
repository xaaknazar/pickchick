/**
 * «Администрирование» -> «Настройки точки» (cloud 102, docs/operations/backoffice-admin.md
 * «Срез 3»): what the owner keeps about the point, as in iiko «Администрирование -> Настройки».
 * The legal entity, the BIN, the code and the name are read only (the operator changes them); the
 * owner edits the address in Kazakh and Russian, the phone, the opening hours per weekday, the
 * start of the business day (00:00-06:00, every 30 minutes) and the receipt texts (thanks and the
 * bottom line, Kazakh and Russian, at most two lines of 48 characters per language). Every save is
 * a new version with a reason. Shown only with capabilities.branch_settings (the right
 * admin.settings of «Владелец»). Every value of the read is checked here before the page draws
 * it. Pure, no DOM.
 */
import { ApiError } from './api.js';

export const BRANCH_SETTINGS_PERMISSION = 'admin.settings';
export const RECEIPT_LINE_MAX = 48;
export const RECEIPT_LINES_MAX = 2;
export const ADDRESS_MAX = 200;
export const START_MAX = 360;
export const START_STEP = 30;
/** Monday first, as the server keeps them. */
export const WEEKDAYS = [
  'Понедельник',
  'Вторник',
  'Среда',
  'Четверг',
  'Пятница',
  'Суббота',
  'Воскресенье',
] as const;

export const branchSettingsAvailable = (data: { capabilities?: unknown } | null | undefined) =>
  Boolean(
    data?.capabilities &&
    typeof data.capabilities === 'object' &&
    (data.capabilities as Record<string, unknown>)['branch_settings'] === true,
  );

export type OpeningDay = { open: string; close: string } | null;
export type ReceiptTexts = {
  thanks_kk: string[];
  thanks_ru: string[];
  footer_kk: string[];
  footer_ru: string[];
};
export type BranchSettings = {
  address_kk: string | null;
  address_ru: string | null;
  phone: string | null;
  opening_hours: OpeningDay[];
  business_day_start: number;
  receipt: ReceiptTexts;
};
export type DeliveryState =
  | 'none'
  | 'no_register'
  | 'not_sent'
  | 'published'
  | 'delivered'
  | 'applied'
  | 'rejected'
  | 'old_edge';
export type SettingsView = {
  branch: { id: string; code: string; name: string };
  legal_entity: { name: string; bin: string } | null;
  version: number | null;
  saved_at: string | null;
  saved_by: string | null;
  reason: string | null;
  settings: BranchSettings;
  history: { version: number; saved_at: string; saved_by: string | null; reason: string }[];
  delivery: { state: DeliveryState; version: number | null; recorded_at: string | null };
  can_edit: boolean;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const CLOSE = /^(([01]\d|2[0-3]):[0-5]\d|24:00)$/;
const PHONE = /^\+7\d{10}$/;
// eslint-disable-next-line no-control-regex -- control characters are exactly what is refused
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const STATES: readonly DeliveryState[] = [
  'none',
  'no_register',
  'not_sent',
  'published',
  'delivered',
  'applied',
  'rejected',
  'old_edge',
];

const bad = (): never => {
  throw new ApiError('INVALID_RESPONSE');
};
const obj = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : bad();
const str = (v: unknown, max = 500): string =>
  typeof v === 'string' && v.length <= max ? v : bad();
const textOrNull = (v: unknown, max: number) => (v === null ? null : str(v, max));
const iso = (v: unknown) => {
  const s = str(v, 40);
  return Number.isFinite(Date.parse(s)) ? s : bad();
};
const isoOrNull = (v: unknown) => (v === null ? null : iso(v));
const int = (v: unknown, min: number, max: number) =>
  Number.isInteger(v) && (v as number) >= min && (v as number) <= max ? (v as number) : bad();
const lines = (v: unknown) =>
  Array.isArray(v) && v.length <= RECEIPT_LINES_MAX
    ? v.map((x) => str(x, RECEIPT_LINE_MAX))
    : bad();

function parseSettings(v: unknown): BranchSettings {
  const s = obj(v);
  const hours =
    Array.isArray(s.opening_hours) && s.opening_hours.length === 7 ? s.opening_hours : bad();
  const r = obj(s.receipt);
  return {
    address_kk: textOrNull(s.address_kk, ADDRESS_MAX),
    address_ru: textOrNull(s.address_ru, ADDRESS_MAX),
    phone: s.phone === null ? null : PHONE.test(str(s.phone, 12)) ? (s.phone as string) : bad(),
    opening_hours: hours.map((d) => {
      if (d === null) return null;
      const x = obj(d);
      const open = str(x.open, 5),
        close = str(x.close, 5);
      return TIME.test(open) && CLOSE.test(close) ? { open, close } : bad();
    }),
    business_day_start: (() => {
      const m = int(s.business_day_start, 0, START_MAX);
      return m % START_STEP === 0 ? m : bad();
    })(),
    receipt: {
      thanks_kk: lines(r.thanks_kk),
      thanks_ru: lines(r.thanks_ru),
      footer_kk: lines(r.footer_kk),
      footer_ru: lines(r.footer_ru),
    },
  };
}

/** GET .../admin/settings, checked. */
export function parseBranchSettings(value: unknown): SettingsView {
  const v = obj(value);
  if (v.schema_version !== 1) bad();
  const branch = obj(v.branch);
  const legal = v.legal_entity === null ? null : obj(v.legal_entity);
  const delivery = obj(v.receipt_delivery);
  const state = str(delivery.state, 20) as DeliveryState;
  if (!STATES.includes(state)) bad();
  if (!UUID.test(str(branch.id, 36))) bad();
  return {
    branch: { id: branch.id as string, code: str(branch.code, 40), name: str(branch.name, 200) },
    legal_entity: legal ? { name: str(legal.name, 300), bin: str(legal.bin, 12) } : null,
    version: v.version === null ? null : int(v.version, 1, 2147483647),
    saved_at: isoOrNull(v.saved_at),
    saved_by: textOrNull(v.saved_by, 200),
    reason: textOrNull(v.reason, 500),
    settings: parseSettings(v.settings),
    history: (Array.isArray(v.history) && v.history.length <= 50 ? v.history : bad()).map((h) => {
      const x = obj(h);
      return {
        version: int(x.version, 1, 2147483647),
        saved_at: iso(x.saved_at),
        saved_by: textOrNull(x.saved_by, 200),
        reason: str(x.reason, 500),
      };
    }),
    delivery: {
      state,
      version: delivery.version === null ? null : int(delivery.version, 1, 2147483647),
      recorded_at: isoOrNull(delivery.recorded_at),
    },
    can_edit: v.can_edit === true,
  };
}

/** What the form holds: plain strings, one textarea per text (a line per row). */
export type SettingsForm = {
  address_kk: string;
  address_ru: string;
  phone: string;
  hours: { closed: boolean; open: string; close: string }[];
  start: number;
  thanks_kk: string;
  thanks_ru: string;
  footer_kk: string;
  footer_ru: string;
  reason: string;
};
export function formOf(s: BranchSettings): SettingsForm {
  return {
    address_kk: s.address_kk ?? '',
    address_ru: s.address_ru ?? '',
    phone: s.phone ?? '',
    hours: s.opening_hours.map((d) =>
      d
        ? { closed: false, open: d.open, close: d.close }
        : { closed: true, open: '10:00', close: '22:00' },
    ),
    start: s.business_day_start,
    thanks_kk: s.receipt.thanks_kk.join('\n'),
    thanks_ru: s.receipt.thanks_ru.join('\n'),
    footer_kk: s.receipt.footer_kk.join('\n'),
    footer_ru: s.receipt.footer_ru.join('\n'),
    reason: '',
  };
}

/** «HH:MM» of a start in minutes. */
export const startText = (m: number) =>
  `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
/** 00:00, 00:30 ... 06:00. */
export const startOptions = () =>
  Array.from({ length: START_MAX / START_STEP + 1 }, (_, i) => ({
    value: String(i * START_STEP),
    label: startText(i * START_STEP),
  }));

/** A phone as the owner types it: spaces, brackets and dashes dropped, 8 at the start read as +7. */
export function normalPhone(value: string): string {
  const digits = value.replace(/[\s()-]/g, '');
  if (/^8\d{10}$/.test(digits)) return '+7' + digits.slice(1);
  if (/^7\d{10}$/.test(digits)) return '+' + digits;
  return digits;
}
/** The lines of a textarea: trimmed, empty lines left out. */
export const textLines = (value: string) =>
  value
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

export type FormProblem = { field: string; text: string };
const LABELS: Record<string, string> = {
  thanks_kk: 'Благодарность на казахском',
  thanks_ru: 'Благодарность на русском',
  footer_kk: 'Строка внизу на казахском',
  footer_ru: 'Строка внизу на русском',
};

/** The settings of the form, or the first problem in Russian (the server checks the same again). */
export function settingsOfForm(f: SettingsForm): { settings: BranchSettings } | FormProblem {
  const kk = f.address_kk.trim(),
    ru = f.address_ru.trim();
  if (!kk !== !ru)
    return {
      field: kk ? 'address_ru' : 'address_kk',
      text: 'Укажите адрес на обоих языках или оставьте оба поля пустыми.',
    };
  for (const [name, value] of [
    ['address_kk', kk],
    ['address_ru', ru],
  ] as const) {
    if (value.length > ADDRESS_MAX)
      return { field: name, text: `Адрес длиннее ${ADDRESS_MAX} символов.` };
    if (CONTROL.test(value)) return { field: name, text: 'Адрес пишется одной строкой.' };
  }
  const phone = normalPhone(f.phone.trim());
  if (phone && !PHONE.test(phone))
    return { field: 'phone', text: 'Телефон точки: +7 и 10 цифр, например +7 727 000 00 00.' };
  const hours: OpeningDay[] = [];
  for (const [i, d] of f.hours.entries()) {
    if (d.closed) {
      hours.push(null);
      continue;
    }
    if (!TIME.test(d.open) || !CLOSE.test(d.close))
      return { field: `hours.${i}`, text: `${WEEKDAYS[i]}: укажите время открытия и закрытия.` };
    if (d.open === d.close)
      return {
        field: `hours.${i}`,
        text: `${WEEKDAYS[i]}: открытие и закрытие совпадают. Для круглосуточной работы укажите 00:00 и 24:00.`,
      };
    hours.push({ open: d.open, close: d.close });
  }
  if (hours.length !== 7) return { field: 'hours', text: 'Нужны часы работы на все семь дней.' };
  if (!Number.isInteger(f.start) || f.start < 0 || f.start > START_MAX || f.start % START_STEP)
    return { field: 'start', text: 'Начало учётного дня: с 00:00 до 06:00, шаг 30 минут.' };
  const receipt: ReceiptTexts = {
    thanks_kk: textLines(f.thanks_kk),
    thanks_ru: textLines(f.thanks_ru),
    footer_kk: textLines(f.footer_kk),
    footer_ru: textLines(f.footer_ru),
  };
  for (const name of ['thanks_kk', 'thanks_ru', 'footer_kk', 'footer_ru'] as const) {
    const list = receipt[name];
    if (list.length > RECEIPT_LINES_MAX)
      return { field: name, text: `${LABELS[name]}: не больше ${RECEIPT_LINES_MAX} строк.` };
    const long = list.findIndex((l) => l.length > RECEIPT_LINE_MAX);
    if (long >= 0)
      return {
        field: name,
        text: `${LABELS[name]}: строка ${long + 1} длиннее ${RECEIPT_LINE_MAX} символов.`,
      };
  }
  for (const kind of ['thanks', 'footer'] as const)
    if (!receipt[`${kind}_kk`].length !== !receipt[`${kind}_ru`].length)
      return {
        field: receipt[`${kind}_kk`].length ? `${kind}_ru` : `${kind}_kk`,
        text: `${kind === 'thanks' ? 'Благодарность' : 'Строка внизу'}: заполните оба языка или оставьте оба поля пустыми.`,
      };
  return {
    settings: {
      address_kk: kk || null,
      address_ru: ru || null,
      phone: phone || null,
      opening_hours: hours,
      business_day_start: f.start,
      receipt,
    },
  };
}

export const isProblem = (x: { settings: BranchSettings } | FormProblem): x is FormProblem =>
  'field' in x;

/** The reason of a save, or the problem in Russian. */
export function reasonProblem(reason: string): string | null {
  const r = reason.trim();
  if (r.length < 3) return 'Напишите причину изменения (не меньше 3 символов).';
  if (r.length > 500) return 'Причина длиннее 500 символов.';
  return null;
}

/** The command of «Сохранить»: a new version on top of the version the owner edited. */
export const saveCommand = (view: SettingsView, settings: BranchSettings) => ({
  type: 'branch_settings_save' as const,
  expected_version: view.version ?? 0,
  settings,
});

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
/** The form says something other than the saved settings. */
export function formChanged(view: SettingsView, f: SettingsForm): boolean {
  const out = settingsOfForm(f);
  return isProblem(out) || !same(out.settings, view.settings);
}

/** What the receipt of the cash desk prints with these texts (Kazakh first and larger). */
export function receiptPreview(f: SettingsForm) {
  const kk = textLines(f.thanks_kk),
    ru = textLines(f.thanks_ru);
  const footerKk = textLines(f.footer_kk),
    footerRu = textLines(f.footer_ru);
  const own = kk.length > 0 && ru.length > 0;
  return [
    ...(own
      ? [...kk.map((t) => ({ lead: true, text: t })), ...ru.map((t) => ({ lead: false, text: t }))]
      : [
          { lead: false, text: 'PickChick-ті таңдағаныңызға рахмет!' },
          { lead: false, text: 'Спасибо, что выбрали PickChick!' },
        ]),
    { lead: false, text: 'pickchick.kz' },
    ...(footerKk.length && footerRu.length
      ? [
          ...footerKk.map((t) => ({ lead: true, text: t })),
          ...footerRu.map((t) => ({ lead: false, text: t })),
        ]
      : []),
  ];
}

/** Almaty time of an instant, «05.12.2026, 14:30». */
export function savedText(at: string) {
  return new Intl.DateTimeFormat('ru-RU', {
    timeZone: 'Asia/Almaty',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(at));
}

/** How far the receipt texts got to the cash desk, in Russian. */
export function deliveryText(d: SettingsView['delivery']): string {
  const v = d.version === null ? '' : ` (версия справочников ${d.version})`;
  switch (d.state) {
    case 'none':
      return 'Тексты чека не заданы: касса печатает свои строки.';
    case 'no_register':
      return 'Справочники кассы ещё не опубликованы: тексты уйдут на кассу с первой версией справочников.';
    case 'not_sent':
      return `Тексты ещё не ушли на кассу${v}. Сохраните настройки ещё раз.`;
    case 'published':
      return `Тексты опубликованы${v}, касса их ещё не забрала.`;
    case 'delivered':
      return `Касса забрала тексты${v}, ждём подтверждения.`;
    case 'applied':
      return `Касса применила тексты${v}: они печатаются на чеке.`;
    case 'rejected':
      return `Касса отклонила версию справочников${v}. Обратитесь к оператору.`;
    case 'old_edge':
      return `Сервер точки ещё не обновлён: касса применила справочники без текстов${v}. После обновления тексты придут сами.`;
  }
}

/** A refusal of the server in Russian. */
export function settingsErrorText(e: unknown): string {
  if (!(e instanceof ApiError)) return 'Не удалось связаться с сервером. Повторите позже.';
  switch (e.reason) {
    case 'BRANCH_SETTINGS_STALE':
      return 'Настройки только что изменили в другом окне. Загрузите их заново и повторите.';
    case 'BRANCH_SETTINGS_INVALID':
      return 'Настройки не прошли проверку на сервере: проверьте поля и повторите.';
    case 'REGISTER_SETTINGS_READ_ONLY':
      return 'Справочники кассы сейчас только для чтения: тексты чека не сохранены. Обратитесь к оператору.';
  }
  if (e.code === 'FORBIDDEN') return 'Настройки точки меняет только владелец.';
  if (e.code === 'NOT_READY')
    return 'Настройки точки пока не включены на сервере. Обновите страницу позже.';
  if (e.code === 'CONFLICT')
    return 'Настройки только что изменили в другом окне. Загрузите их заново и повторите.';
  if (e.code === 'PENDING') return 'Предыдущее действие ещё выполняется. Подождите.';
  if (e.code === 'INVALID_RESPONSE') return 'Сервер прислал непонятный ответ. Обновите страницу.';
  return 'Не удалось сохранить настройки. Повторите позже.';
}
