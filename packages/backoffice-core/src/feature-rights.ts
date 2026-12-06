import type { DatabaseClient } from '@pickchick/database';
import type { BackofficeOptions } from './stops.js';
import type { BackofficeP1Permission, BackofficeP2Permission } from './roles.js';
import { stockP1Ready } from './stock-p1.js';
import { autoconsumeAvailable } from './consumption-store.js';
import { managerShiftsAvailable } from './manager-shifts-store.js';
import { P1_FEATURE_RELATIONS, p1RelationsReady } from './p1-flags.js';
import { staffAssignmentAvailable, supplyAvailable } from './p2-flags.js';
import { STAFF_ASSIGNMENT_PERMISSIONS, SUPPLY_PERMISSIONS } from './p2-commands.js';
import { nomenclatureReady } from './nomenclature.js';
import { nomenclatureWritable } from './nomenclature-edit.js';
import { storeDocumentsReady, storeDocumentsWritable } from './store-documents.js';
import { placeRulesReady, placeRulesWritable } from './store-place-rules.js';
import {
  REGISTER_SETTINGS_PERMISSION,
  registerSettingsReady,
  registerSettingsWritable,
} from './register-settings.js';
import { CASH_SHIFTS_ACCEPT_PERMISSION, cashShiftsWritable } from './cash-shifts.js';
import { STAFF_PIN_PERMISSION, staffRosterReady, staffRosterWritable } from './pos-staff-roster.js';
import { AUDIT_READ_PERMISSION } from './event-journal.js';

/**
 * Which P1 and second-wave rights are «available» (design-bo-ui 2 rule 5: a P1 right is listed only
 * while its feature is). One list for GET branches/:id permissions[] and for the role editor of
 * «Администрирование» (backoffice-admin.md «Срез 1»: «права P1 видны в роли, только пока включена
 * их функция»), so both show exactly the same rights.
 */
export type FeatureAvailability = Readonly<{
  /** Stock P1: stock v2 with cloud075 and its rights (stock-p1.ts stockP1Ready). */
  stockP1: boolean;
  autoconsume: boolean;
  managerShifts: boolean;
  staffPositions: boolean;
  discounts: boolean;
  /** BACKOFFICE_CALCULATOR_ENABLED: ingredients and recipes apart from records.write. */
  calculator: boolean;
  nomenclatureEdit: boolean;
  storeDocsEdit: boolean;
  placeRules: boolean;
  registerSettingsEdit: boolean;
  cashShiftsAccept: boolean;
  staffPins: boolean;
  eventJournal: boolean;
  supply: boolean;
  staffAssignment: boolean;
}>;

/** The P1 and second-wave rights of the features that are available (pure). */
export function featureRightLists(a: FeatureAvailability): {
  p1: BackofficeP1Permission[];
  p2: BackofficeP2Permission[];
} {
  return {
    p1: [
      ...(a.stockP1 ? (['stock.reverse', 'menu_links.write', 'menu_links.approve'] as const) : []),
      ...(a.autoconsume ? (['stock.settings', 'consumption.write'] as const) : []),
      ...(a.managerShifts ? (['manager_shifts.write', 'manager_shifts.template'] as const) : []),
      ...(a.staffPositions ? (['staff.positions'] as const) : []),
      // Discounts (step 7): the editor, while the 075 rights are there.
      ...(a.discounts ? (['discounts.write'] as const) : []),
      // Бухгалтер-калькулятор (28.11): ingredients and recipes apart from records.
      ...(a.calculator ? (['stock_records.write'] as const) : []),
      // «Номенклатура и техкарты» (02.12): the three iiko rights of the editor.
      ...(a.nomenclatureEdit
        ? (['nomenclature.write', 'charts.write', 'charts.write_past'] as const)
        : []),
      ...(a.storeDocsEdit ? (['store_docs.write', 'store_docs.write_past'] as const) : []),
      ...(a.placeRules ? (['stock.settings'] as const) : []),
      ...(a.registerSettingsEdit ? ([REGISTER_SETTINGS_PERMISSION] as const) : []),
      ...(a.cashShiftsAccept ? ([CASH_SHIFTS_ACCEPT_PERMISSION] as const) : []),
      ...(a.staffPins ? ([STAFF_PIN_PERMISSION] as const) : []),
      // «Журнал событий» (05.12, cloud 101): while its flag is on.
      ...(a.eventJournal ? ([AUDIT_READ_PERMISSION] as const) : []),
    ],
    // Second wave (bo-ui2): suppliers and requests while the 076 rights are there; step 5: the
    // staff assignment while it is available.
    p2: [
      ...(a.supply ? SUPPLY_PERMISSIONS : []),
      ...(a.staffAssignment ? STAFF_ASSIGNMENT_PERMISSIONS : []),
    ],
  };
}

type Db = Pick<DatabaseClient, 'query'>;
/**
 * The availability of every feature with a right of its own, read the same way GET branches/:id
 * reads it (each check only while its flag is on, so with every flag off nothing is queried).
 */
export async function featureAvailability(
  db: Db,
  options: BackofficeOptions,
): Promise<FeatureAvailability> {
  const stockP1 = options.stockV2Enabled === true && (await stockP1Ready(db));
  const calculator = options.calculatorEnabled === true;
  const storeDocsEdit =
    calculator && (await storeDocumentsReady(db)) && (await storeDocumentsWritable(db));
  const roster = options.staffRosterEnabled === true && options.staffPositionsEnabled === true;
  return {
    stockP1,
    autoconsume: stockP1 && (await autoconsumeAvailable(db, options)),
    managerShifts:
      options.managerShiftsEnabled === true && (await managerShiftsAvailable(db, options)),
    staffPositions: options.staffPositionsEnabled === true,
    discounts:
      options.discountsEnabled === true &&
      (await p1RelationsReady(db, P1_FEATURE_RELATIONS.discounts)),
    calculator,
    nomenclatureEdit:
      calculator && (await nomenclatureReady(db)) && (await nomenclatureWritable(db)),
    storeDocsEdit,
    placeRules: storeDocsEdit && (await placeRulesReady(db)) && (await placeRulesWritable(db)),
    registerSettingsEdit:
      (calculator || options.registerSettingsDeliveryEnabled === true) &&
      (await registerSettingsReady(db)) &&
      (await registerSettingsWritable(db)),
    cashShiftsAccept: options.posDayEnabled === true && (await cashShiftsWritable(db)),
    staffPins: roster && (await staffRosterReady(db)) && (await staffRosterWritable(db)),
    eventJournal: options.eventJournalEnabled === true,
    supply: options.supplyEnabled === true && (await supplyAvailable(db, options)),
    staffAssignment:
      options.staffAssignmentEnabled === true && (await staffAssignmentAvailable(db, options)),
  };
}
