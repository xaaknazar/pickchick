// «Явки с кассы» in the cabinet (cloud 098, stage 5 «Персонал», slice 2): the time sheet proposes
// the unresolved marks of the month as intervals, «с кассы» or «с устройства», and never approves
// anything by itself. Pure functions of workforce-model.ts; synthetic ids only.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MARK_DIRECTIONS,
  MARK_ISSUES,
  attendanceProposals,
  intervalsText,
  markLine,
  markSource,
  markTime,
} from '../../apps/backoffice/dist/workforce-model.js';

const MONTH = '2026-09-01';
const A = '00000000-0000-4000-8000-00000000000a',
  B = '00000000-0000-4000-8000-00000000000b';
let n = 0;
const id = () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;
/** A cash desk mark as the snapshot returns it (bo_workforce_events, source pos). */
const pos = (employee, shift, direction, at, extra = {}) => ({
  id: id(),
  employee_id: employee,
  source: 'pos',
  direction,
  occurred_at: at,
  payload: { attendance_id: id(), personal_shift_id: shift, ...extra },
});
const device = (employee, direction, at) => ({
  id: id(),
  employee_id: employee,
  source: 'manual_csv',
  direction,
  occurred_at: at,
  payload: {},
});
const time = (employee, date, status, source_event_ids = []) => ({
  id: id(),
  kind: 'time',
  revision: 1,
  payload: { employee_id: employee, date, status, source_event_ids, intervals: [] },
});

test('a personal shift of the cash desk is one proposal: interval to the second, «с кассы»', () => {
  const shift = id();
  const open = pos(A, shift, 'in', '2026-09-01T04:00:12.000Z');
  const close = pos(A, shift, 'out', '2026-09-01T12:30:05.000Z', {
    closed_by_staff_id: id(),
  });
  const [p, ...rest] = attendanceProposals([close, open], [], MONTH);
  assert.deepEqual(rest, []);
  assert.equal(p.key, `pos:${shift}`);
  assert.equal(p.date, '2026-09-01');
  assert.equal(p.employee_id, A);
  assert.equal(p.issue, null);
  assert.deepEqual(p.intervals, [{ start: '2026-09-01T04:00:12Z', end: '2026-09-01T12:30:05Z' }]);
  assert.deepEqual(
    p.events.map((e) => e.id),
    [open.id, close.id],
  );
  assert.equal(p.closed_by, true);
  assert.equal(p.existing, null);
  assert.equal(markLine(p), 'приход 09:00:12, уход 17:30:05, с кассы, закрыл менеджер смены');
  assert.equal(intervalsText(p.intervals), '09:00-17:30');
});

test('an overnight shift belongs to the day it opened; an open shift is an issue, not an interval', () => {
  const night = id(),
    open = id();
  const proposals = attendanceProposals(
    [
      pos(A, night, 'in', '2026-09-01T17:00:00Z'),
      pos(A, night, 'out', '2026-09-01T22:15:00Z'),
      pos(B, open, 'in', '2026-09-03T03:00:00Z'),
    ],
    [],
    MONTH,
  );
  assert.equal(proposals.length, 2);
  assert.equal(proposals[0].date, '2026-09-01');
  assert.equal(markLine(proposals[0]), 'приход 22:00:00, уход 03:15:00 (+1 день), с кассы');
  assert.deepEqual(proposals[1].intervals, []);
  assert.equal(proposals[1].issue, 'open');
  assert.equal(MARK_ISSUES[proposals[1].issue], 'Нет ухода: смена на кассе ещё открыта');
  // A close without its open (the open is in another month or lost) and a too long shift.
  const lone = id(),
    long = id();
  const issues = attendanceProposals(
    [
      pos(A, lone, 'out', '2026-09-05T12:00:00Z'),
      pos(B, long, 'in', '2026-09-06T03:00:00Z'),
      pos(B, long, 'out', '2026-09-07T04:00:00Z'),
    ],
    [],
    MONTH,
  ).map((p) => p.issue);
  assert.deepEqual(issues, ['missing_in', 'too_long']);
});

test('approved entries resolve their marks; a draft of the day is edited, never a second entry', () => {
  const shift = id(),
    other = id();
  const open = pos(A, shift, 'in', '2026-09-02T04:00:00Z');
  const close = pos(A, shift, 'out', '2026-09-02T12:00:00Z');
  const later = pos(A, other, 'in', '2026-09-04T04:00:00Z');
  const laterClose = pos(A, other, 'out', '2026-09-04T12:00:00Z');
  const approved = time(A, '2026-09-02', 'approved', [open.id, close.id]);
  const draft = time(A, '2026-09-04', 'draft', [later.id]);
  const voided = time(A, '2026-09-04', 'voided');
  const proposals = attendanceProposals(
    [open, close, later, laterClose],
    [approved, voided, draft],
    MONTH,
  );
  assert.deepEqual(
    proposals.map((p) => [p.date, p.existing]),
    [['2026-09-04', draft.id]],
  );
  // A deleted approved entry no longer resolves anything.
  const deleted = { ...approved, payload: { ...approved.payload, deleted: true } };
  assert.equal(attendanceProposals([open, close], [deleted], MONTH).length, 1);
});

test('device marks pair per person and day in time order, «с устройства»; other months are left out', () => {
  const marks = [
    device(B, 'in', '2026-09-10T03:00:00Z'),
    device(B, 'break_start', '2026-09-10T07:00:00Z'),
    device(B, 'break_end', '2026-09-10T07:30:00Z'),
    device(B, 'out', '2026-09-10T12:00:00Z'),
    device(A, 'in', '2026-08-31T03:00:00Z'),
    pos(A, id(), 'in', '2026-10-01T03:00:00Z'),
  ];
  const [p, ...rest] = attendanceProposals(marks, [], MONTH);
  assert.deepEqual(rest, []);
  assert.equal(markSource(p.source), 'с устройства');
  assert.deepEqual(p.intervals, [
    { start: '2026-09-10T03:00:00Z', end: '2026-09-10T07:00:00Z' },
    { start: '2026-09-10T07:30:00Z', end: '2026-09-10T12:00:00Z' },
  ]);
  assert.equal(intervalsText(p.intervals), '08:00-12:00\n12:30-17:00');
  // A repeated «in» or a mark of unknown type is an issue.
  const repeated = attendanceProposals(
    [device(A, 'in', '2026-09-11T03:00:00Z'), device(A, 'in', '2026-09-11T04:00:00Z')],
    [],
    MONTH,
  );
  assert.equal(repeated[0].issue, 'repeated');
  const unknown = attendanceProposals([device(A, 'unknown', '2026-09-12T03:00:00Z')], [], MONTH);
  assert.equal(unknown[0].issue, 'unknown');
});

test('mark texts are Russian words with a plain hyphen, never long dashes or «тест»', () => {
  const texts = [
    ...Object.values(MARK_DIRECTIONS),
    ...Object.values(MARK_ISSUES),
    markSource('pos'),
    markSource('manual_csv'),
    markTime('2026-09-01T23:30:00Z', '2026-09-01'),
  ];
  for (const text of texts) {
    assert.doesNotMatch(text, /[‒-―]/, text);
    assert.doesNotMatch(text, /тест/i, text);
  }
  assert.equal(markTime('2026-09-01T23:30:00Z', '2026-09-01'), '04:30:00 (+1 день)');
});
