/**
 * «Персонал», slice 3 in the cabinet (cloud 099; docs/operations/backoffice-staff.md «Срез 3»): pure
 * functions of the «Смены» tab for pay schemes of positions, staff meals and payments, and the
 * statement with its four columns. Used only while the snapshot says `pay_ready`; without 099 the
 * tab is exactly as before.
 */
import { minor, money } from './finance-model.js';

type Data = Record<string, unknown>;
export const PAY_TYPE_LABELS: Readonly<Record<string, string>> = Object.freeze({
  hourly: 'За час',
  shift: 'За смену',
  salary: 'Оклад',
});
export const MEAL_POLICY_LABELS: Readonly<Record<string, string>> = Object.freeze({
  free: 'Не удерживать',
  full: 'Удерживать полностью',
  over_limit: 'Удерживать сверх лимита за смену',
});
export const PAYMENT_KIND_LABELS: Readonly<Record<string, string>> = Object.freeze({
  advance: 'Аванс',
  salary: 'Зарплата',
});
export const PAYMENT_METHOD_LABELS: Readonly<Record<string, string>> = Object.freeze({
  cash: 'Наличные',
  bank: 'Банк',
});
export const MEAL_MATCH_LABELS: Readonly<Record<string, string>> = Object.freeze({
  manual: 'Сопоставлено вручную',
  skip: 'Не удерживать',
  auto: 'Совпало с ФИО карточки',
  ambiguous: 'Несколько карточек с таким ФИО',
  none: 'Сотрудник не найден',
});
/** The statement is a preview: taxes and statutory premiums are not calculated. */
export const STATEMENT_NOTE = 'до проверки бухгалтером';
/** The select value of «не удерживать» in the meal match. */
export const MEAL_SKIP = 'skip';

export type MealCheck = {
  order_id: string;
  display_number: number;
  business_date: string;
  net_minor: string;
};
export type MealGroup = {
  beneficiary: string;
  texts: string[];
  total_minor: string;
  checks: MealCheck[];
  match: 'manual' | 'skip' | 'auto' | 'ambiguous' | 'none';
  employee_id: string | null;
  match_id: string | null;
  candidates: string[];
};
export type StaffMeals = {
  groups: MealGroup[];
  employees: { employee_id: string; total_minor: string; withheld_minor: string }[];
  unresolved: number;
};
export type StatementLine = {
  employee_id: string;
  payroll_id: string | null;
  status: 'draft' | 'approved' | null;
  base_minor: string;
  bonus_minor: string;
  additions_minor: string;
  accrued_minor: string;
  meals_minor: string;
  deductions_minor: string;
  withheld_minor: string;
  paid_minor: string;
  payments: number;
  to_pay_minor: string;
  meal_checks: MealCheck[];
};

/** The «Кому» text as the server matches it (backoffice-core normalizeBeneficiary). */
export function normalizeBeneficiary(text: string | null | undefined) {
  return (text ?? '').normalize('NFC').trim().replace(/\s+/g, ' ').toLocaleLowerCase('ru-RU');
}
/** A sum of at least zero (a meal limit may be 0), in whole tiyn. */
function minorOrZero(value: string) {
  const v = value.trim().replaceAll(' ', '').replace(',', '.');
  if (/^0+([.]0{1,2})?$/.test(v)) return '0';
  return minor(value);
}

/** The payload of a pay scheme from the editor values; errors in words. */
export function schemePayload(v: Record<string, string | undefined>): Data {
  const code = v['position_code'] ?? '';
  if (!/^[a-z][a-z0-9_]{1,39}$/.test(code)) throw Error('Выберите должность.');
  const type = v['type'] ?? '';
  if (!(type in PAY_TYPE_LABELS)) throw Error('Выберите тип оплаты.');
  const policy = v['meal_policy'] ?? 'free';
  if (!(policy in MEAL_POLICY_LABELS)) throw Error('Выберите правило питания.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v['effective_from'] ?? ''))
    throw Error('Укажите дату начала действия.');
  const payload: Data = {
    position_code: code,
    type,
    amount_minor: minor(v['amount_minor'] ?? ''),
    meal_policy: policy,
    effective_from: v['effective_from'],
  };
  if (type === 'salary') {
    const norm = Number((v['norm_hours'] ?? '').trim());
    if (!Number.isInteger(norm) || norm < 1 || norm > 744)
      throw Error('Укажите норму часов месяца: целое число от 1 до 744.');
    payload['norm_hours'] = norm;
  }
  if (policy === 'over_limit')
    payload['meal_limit_minor'] = minorOrZero(v['meal_limit_minor'] ?? '');
  return payload;
}
/** «Оклад 250 000,00 ₸ за 176 ч», «За смену 8 000,00 ₸», «За час 1 500,00 ₸». */
export function schemeText(p: Data) {
  const amount = money(String(p['amount_minor']));
  return p['type'] === 'salary'
    ? `Оклад ${amount} за ${p['norm_hours']} ч`
    : `${PAY_TYPE_LABELS[String(p['type'])] ?? 'Оплата'} ${amount}`;
}
/** «Сверх лимита 1 500,00 ₸ за смену» and the other meal rules in words. */
export function mealPolicyText(p: Data) {
  return p['meal_policy'] === 'over_limit'
    ? `Удерживать сверх ${money(String(p['meal_limit_minor'] ?? '0'))} за смену`
    : (MEAL_POLICY_LABELS[String(p['meal_policy'])] ?? 'Не удерживать');
}

/** The payload of a new payment; errors in words. */
export function paymentPayload(v: Record<string, string | undefined>, todayDate: string): Data {
  if (!v['employee_id']) throw Error('Выберите сотрудника.');
  const date = v['date'] ?? '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw Error('Укажите дату выплаты.');
  if (date > todayDate) throw Error('Выплату нельзя внести будущей датой.');
  const kind = v['kind'] ?? '';
  if (!(kind in PAYMENT_KIND_LABELS)) throw Error('Выберите вид выплаты.');
  const method = v['method'] ?? '';
  if (!(method in PAYMENT_METHOD_LABELS)) throw Error('Выберите способ выплаты.');
  return {
    employee_id: v['employee_id'],
    date,
    kind,
    amount_minor: minor(v['amount_minor'] ?? ''),
    method,
    note: (v['note'] ?? '').trim(),
    status: 'active',
  };
}
/** The same payment voided with a reason (the only change a payment takes). */
export function voidedPayment(previous: Data, reason: string): Data {
  const why = reason.trim();
  if (why.length < 3) throw Error('Укажите причину аннулирования: минимум 3 символа.');
  if (previous['status'] !== 'active') throw Error('Выплата уже аннулирована.');
  return { ...previous, status: 'voided', void_reason: why };
}
/** The meal match of a month: a person, or `MEAL_SKIP` for «не удерживать». */
export function mealMatchPayload(month: string, beneficiary: string, choice: string): Data {
  if (!choice) throw Error('Выберите сотрудника или «Не удерживать».');
  return {
    month,
    beneficiary: normalizeBeneficiary(beneficiary),
    employee_id: choice === MEAL_SKIP ? null : choice,
  };
}
/** «№ 12 от 03.11.2026: 1 800,00 ₸; № 15 ...». */
export function mealChecksText(checks: readonly MealCheck[]) {
  return checks
    .map(
      (c) =>
        `№ ${c.display_number} от ${c.business_date.slice(8, 10)}.${c.business_date.slice(5, 7)}.${c.business_date.slice(0, 4)}: ${money(c.net_minor)}`,
    )
    .join('; ');
}
/** The four columns of the statement, summed. */
export function statementTotals(lines: readonly StatementLine[]) {
  const sum = (key: 'accrued_minor' | 'withheld_minor' | 'paid_minor' | 'to_pay_minor') =>
    String(lines.reduce((n, l) => n + BigInt(l[key]), 0n));
  return {
    accrued_minor: sum('accrued_minor'),
    withheld_minor: sum('withheld_minor'),
    paid_minor: sum('paid_minor'),
    to_pay_minor: sum('to_pay_minor'),
  };
}
/** An overpayment (to pay below zero) is shown in red. */
export const overpaid = (line: Pick<StatementLine, 'to_pay_minor'>) =>
  BigInt(line.to_pay_minor) < 0n;
/** The CSV of the statement: header with the review note, a row per person and the total. */
export function statementCsv(
  month: string,
  lines: readonly StatementLine[],
  name: (employee: string) => string,
): string[][] {
  const totals = statementTotals(lines);
  return [
    [`Расчётная ведомость за ${month.slice(5, 7)}.${month.slice(0, 4)}, ${STATEMENT_NOTE}`],
    ['Сотрудник', 'Начислено', 'Удержано', 'Из них питание', 'Выплачено', 'К выплате'],
    ...lines.map((l) => [
      name(l.employee_id),
      money(l.accrued_minor),
      money(l.withheld_minor),
      money(l.meals_minor),
      money(l.paid_minor),
      money(l.to_pay_minor),
    ]),
    [
      'Итого',
      money(totals.accrued_minor),
      money(totals.withheld_minor),
      money(String(lines.reduce((n, l) => n + BigInt(l.meals_minor), 0n))),
      money(totals.paid_minor),
      money(totals.to_pay_minor),
    ],
  ];
}
