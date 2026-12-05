import { POS_CHANNELS, type Discount } from './discounts-model.js';
import { rejectReasonText, type RegisterSettingsView } from './register-settings-model.js';

/**
 * «Скидки на кассе» (04.12, docs/operations/backoffice-pos-discounts.md): where an active discount
 * of the cabinet is on its way to the cash desk, from the register settings read (GET
 * .../ops/nomenclature?register=settings: the newest version with its `payload.discounts` and its
 * `delivery`). Pure; the page is discounts.ts.
 */

export type TillState = 'not_pos' | 'no_version' | 'waiting' | 'delivered' | 'applied' | 'rejected';
export type TillStatus = { state: TillState; tone: 'off' | 'wait' | 'good' | 'bad'; text: string };
/** Whether a discount has a channel of the cash desk (otherwise it never goes into a version). */
export const forTill = (d: Pick<Discount, 'scope'>) =>
  d.scope.channels.some((c) => (POS_CHANNELS as readonly string[]).includes(c));
/**
 * The «На кассе» line of an active discount (null for a draft or an archived one, or without the
 * register settings read). The discount is on its way when the newest version of «Справочники
 * кассы» holds its id with its current revision; then the delivery of that version tells where it
 * is: delivered to the point, applied on the cash desk or rejected. Otherwise it waits for the
 * next version (the cloud makes one when a discount changes, once a version exists).
 */
export function tillStatus(
  d: Pick<Discount, 'id' | 'revision' | 'state' | 'scope'>,
  v: RegisterSettingsView | null | undefined,
): TillStatus | null {
  if (!v || d.state !== 'active') return null;
  if (!forTill(d))
    return {
      state: 'not_pos',
      tone: 'off',
      text: 'На кассе не действует: нет канала Зал, Яндекс Еда, Glovo или Wolt',
    };
  if (v.starter || v.version === null)
    return { state: 'no_version', tone: 'off', text: 'Сначала опубликуйте справочники кассы' };
  const n = v.version,
    s = v.delivery.state;
  const inVersion = v.discounts.some((x) => x.id === d.id && x.revision === d.revision);
  if (inVersion && s === 'applied')
    return { state: 'applied', tone: 'good', text: `На кассе: применена, версия ${n}` };
  if (inVersion && s === 'delivered')
    return {
      state: 'delivered',
      tone: 'wait',
      text: `На кассе: доставлена на точку, версия ${n}, ждём применения`,
    };
  if (inVersion && s === 'rejected')
    return {
      state: 'rejected',
      tone: 'bad',
      text: `На кассе: точка не приняла версию ${n} (${rejectReasonText(v.delivery.reason)})`,
    };
  return { state: 'waiting', tone: 'wait', text: 'На кассе: ждёт отправки' };
}
