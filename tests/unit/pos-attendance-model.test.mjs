// «Явки с кассы» on the posSales wire (cloud 098, edge 036; contracts pos-attendance.ts): the
// event kind `attendance` and its strict parse, shared by the edge sender and the cloud receiver.
// Synthetic ids only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PosAttendanceEventSchema, POS_ATTENDANCE_EVENT_KIND } from '@pickchick/contracts';
import {
  PosSaleEventKindSchema,
  parsePosSaleBatch,
  parsePosSaleEvent,
  posSaleEventViolation,
} from '../../packages/pos-order-sync/dist/index.js';

const BRANCH = '00000000-0000-4000-8000-0000000000b1';
const event = (payload = {}, envelope = {}) => ({
  event_id: '00000000-0000-4000-8000-0000000000e1',
  branch_id: BRANCH,
  sequence: '7',
  kind: 'attendance',
  occurred_at: '2026-09-01T12:30:05.900Z',
  payload: {
    attendance_id: '00000000-0000-4000-8000-0000000000a1',
    personal_shift_id: '00000000-0000-4000-8000-0000000000a2',
    branch_id: BRANCH,
    staff_id: '00000000-0000-4000-8000-0000000000a3',
    terminal_id: '00000000-0000-4000-8000-0000000000a4',
    direction: 'out',
    occurred_at: '2026-09-01T17:30:05.900+05:00',
    closed_by_staff_id: '00000000-0000-4000-8000-0000000000a5',
    ...payload,
  },
  ...envelope,
});

test('attendance is a posSales kind and its payload is the contract event', () => {
  assert.equal(POS_ATTENDANCE_EVENT_KIND, 'attendance');
  assert.ok(PosSaleEventKindSchema.options.includes(POS_ATTENDANCE_EVENT_KIND));
  const parsed = parsePosSaleEvent(event());
  assert.deepEqual(parsed.payload, PosAttendanceEventSchema.parse(event().payload));
  assert.equal(posSaleEventViolation(parsed), null);
  assert.equal(parsePosSaleBatch({ events: [event()] }).events.length, 1);
  const open = event({ direction: 'in', closed_by_staff_id: undefined });
  delete open.payload.closed_by_staff_id;
  assert.equal(parsePosSaleEvent(open).payload.direction, 'in');
});

test('an attendance event is refused when it is not exactly the contract', () => {
  for (const broken of [
    // Only a close names who closed it.
    event({ direction: 'in' }),
    // The payload belongs to the branch of the envelope.
    event({ branch_id: '00000000-0000-4000-8000-0000000000b2' }),
    // No unknown keys, no other directions.
    event({ note: 'x' }),
    event({ direction: 'break_start' }),
    event({ occurred_at: 'yesterday' }),
  ])
    assert.throws(() => parsePosSaleEvent(broken), { code: 'INVALID_REQUEST' });
});
