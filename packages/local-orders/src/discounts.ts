import { discountActiveAt } from '@pickchick/contracts';
import type {
  AppliedDiscount,
  MenuSnapshot,
  PosDiscountChoice,
  Quote,
  RegisterDiscount,
  SalesChannel,
} from '@pickchick/contracts';
import { OrderError } from './errors.js';

/**
 * «Скидки на кассе» (edge 032, docs/operations/backoffice-pos-discounts.md, «Точка (edge 032) и
 * касса», steps 1-8): the edge prices the discounts the cashier chose on a priced cart. iiko method
 * «К полной сумме заказа»: the base of every discount is the gross total of its lines, never what
 * another discount left; only the cap and the distribution see the lines' remainder. Money is
 * BigInt in tiyn, discounts are whole tenge (multiples of 100).
 */
type PricedLine = Quote['lines'][number];
type Priced = Pick<Quote, 'lines' | 'subtotal_minor' | 'discount_minor' | 'total_minor'>;

export interface DiscountRequest {
  /** The cashier's choices in their order (PosDiscountChoicesSchema). */
  choices: readonly PosDiscountChoice[];
  /** The live discounts of the applied register settings (schema 2), or null without them. */
  available: readonly RegisterDiscount[] | null;
  channel: SalesChannel;
  /** Server time of the edge (the schedule is read in Almaty time). */
  at: Date;
}

const TENGE = 100n;

/** Whether a priced line belongs to a discount's scope (both lists empty = every line). */
export function lineInScope(
  discount: Pick<RegisterDiscount, 'scope'>,
  menu: MenuSnapshot,
  line: Pick<PricedLine, 'variant_id'>,
): boolean {
  const { products, categories } = discount.scope;
  if (products.length === 0 && categories.length === 0) return true;
  const item = menu.items.find((candidate) => candidate.variant_id === line.variant_id);
  if (!item) return false;
  if (item.source_id !== undefined && products.includes(item.source_id)) return true;
  const category = menu.categories?.find((candidate) => candidate.id === item.category_id);
  return category !== undefined && categories.includes(category.source_id);
}

/**
 * Steps 1-3 and 6 (shape) without touching money: every chosen discount is in the applied version
 * (DISCOUNT_UNKNOWN), active now for the order's channel with a line in its scope
 * (DISCOUNT_NOT_APPLICABLE), combinable when several (DISCOUNT_NOT_COMBINABLE), above its minimum
 * order (DISCOUNT_MIN_ORDER), and an amount is typed exactly for an open amount
 * (DISCOUNT_AMOUNT_INVALID). Returns the discounts in the cashier's order.
 */
export function chosenDiscounts(
  menu: MenuSnapshot,
  priced: Pick<Priced, 'lines' | 'subtotal_minor'>,
  request: DiscountRequest,
): RegisterDiscount[] {
  const byId = new Map((request.available ?? []).map((d) => [d.id.toLowerCase(), d]));
  const chosen = request.choices.map((choice) => {
    const discount = byId.get(choice.discount_id.toLowerCase());
    if (!discount) throw new OrderError('DISCOUNT_UNKNOWN');
    return discount;
  });
  for (const discount of chosen)
    if (
      !discountActiveAt(discount.schedule, request.at) ||
      !discount.channels.includes(request.channel) ||
      !priced.lines.some((line) => lineInScope(discount, menu, line))
    )
      throw new OrderError('DISCOUNT_NOT_APPLICABLE');
  if (chosen.length > 1 && chosen.some((discount) => !discount.combinable))
    throw new OrderError('DISCOUNT_NOT_COMBINABLE');
  const subtotal = BigInt(priced.subtotal_minor);
  if (
    chosen.some(
      (discount) =>
        discount.min_order_minor !== null && BigInt(discount.min_order_minor) > subtotal,
    )
  )
    throw new OrderError('DISCOUNT_MIN_ORDER');
  request.choices.forEach((choice, index) => {
    if ((chosen[index]!.kind === 'open_amount') !== (choice.amount_minor !== undefined))
      throw new OrderError('DISCOUNT_AMOUNT_INVALID');
  });
  return chosen;
}

/**
 * Largest remainder in whole tenge: `units` tenge over lines in proportion to their capacity (the
 * whole tenge each line still holds); ties go to the lower line number. units <= sum(capacity), so
 * no line gets more than its capacity.
 */
export function distributeTenge(units: bigint, capacity: readonly bigint[]): bigint[] {
  const total = capacity.reduce((sum, c) => sum + c, 0n);
  if (units < 0n || units > total) throw new Error('Distribution exceeds the lines');
  if (units === 0n) return capacity.map(() => 0n);
  const shares = capacity.map((c) => (units * c) / total);
  let rest = units - shares.reduce((sum, s) => sum + s, 0n);
  const order = capacity
    .map((c, index) => ({ index, remainder: (units * c) % total }))
    .filter(({ index }) => shares[index]! < capacity[index]!)
    .sort((a, b) =>
      a.remainder === b.remainder ? a.index - b.index : a.remainder > b.remainder ? -1 : 1,
    );
  for (const { index } of order) {
    if (rest === 0n) break;
    shares[index]! += 1n;
    rest -= 1n;
  }
  if (rest !== 0n) throw new Error('Distribution did not converge');
  return shares;
}

/**
 * Steps 5-8 on the checked discounts: base, amount (percent rounded up to whole tenge in favour of
 * the guest, a fixed amount, or the cashier's amount; capped by what the lines of its scope still
 * hold in whole tenge, where only an open amount above that is DISCOUNT_AMOUNT_INVALID), the
 * distribution in the cashier's order and the quote money. A discount that finds nothing left in
 * its lines is DISCOUNT_NOT_APPLICABLE (a discount is never zero).
 */
export function priceDiscounts(
  menu: MenuSnapshot,
  priced: Priced,
  chosen: readonly RegisterDiscount[],
  choices: readonly PosDiscountChoice[],
): Priced & { discounts: AppliedDiscount[] } {
  const gross = priced.lines.map((line) => BigInt(line.total_minor));
  const taken = priced.lines.map(() => 0n);
  const applied: AppliedDiscount[] = [];
  chosen.forEach((discount, position) => {
    const scope = priced.lines
      .map((line, index) => (lineInScope(discount, menu, line) ? index : -1))
      .filter((index) => index >= 0);
    const base = scope.reduce((sum, index) => sum + gross[index]!, 0n);
    const capacity = scope.map((index) => (gross[index]! - taken[index]!) / TENGE);
    const room = capacity.reduce((sum, c) => sum + c, 0n);
    let units: bigint;
    if (discount.kind === 'percent') {
      // percent_bp of the base in tiyn, up to whole tenge: ceil(base * bp / 10000 / 100).
      const scaled = base * BigInt(discount.percent_bp!);
      units = (scaled + 1_000_000n - 1n) / 1_000_000n;
    } else if (discount.kind === 'amount') units = BigInt(discount.value_minor!) / TENGE;
    else {
      units = BigInt(choices[position]!.amount_minor!) / TENGE;
      if (units > room) throw new OrderError('DISCOUNT_AMOUNT_INVALID');
    }
    if (units > room) units = room;
    if (units === 0n) throw new OrderError('DISCOUNT_NOT_APPLICABLE');
    distributeTenge(units, capacity).forEach((share, k) => {
      taken[scope[k]!]! += share * TENGE;
    });
    applied.push({
      discount_id: discount.id,
      revision: discount.revision,
      name: discount.name,
      receipt_name: discount.receipt_name,
      kind: discount.kind,
      amount_minor: (units * TENGE).toString(),
    });
  });
  const discount = taken.reduce((sum, value) => sum + value, 0n);
  return {
    lines: priced.lines.map((line, index) =>
      taken[index]! > 0n ? { ...line, discount_minor: taken[index]!.toString() } : line,
    ),
    subtotal_minor: priced.subtotal_minor,
    discount_minor: discount.toString(),
    total_minor: (BigInt(priced.subtotal_minor) - discount).toString(),
    discounts: applied,
  };
}

/** Approval subject of action 'discount': ids ascending and the subtotal the manager saw. */
export const discountApprovalSubject = (
  chosen: readonly Pick<RegisterDiscount, 'id'>[],
  subtotal: string,
) => ({
  discount_ids: chosen.map((discount) => discount.id.toLowerCase()).sort(),
  amount_minor: subtotal,
});
