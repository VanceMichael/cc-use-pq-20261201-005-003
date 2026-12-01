import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import type {TestContext} from 'node:test';
import {DeskError} from '../src/contracts.js';
import type {Actor, StaffRole} from '../src/contracts.js';
import {custodyDesk, receiptLookup} from '../src/custody.js';
import {candidatePlans, caseDetail, stationCalendar, workQueue} from '../src/planning.js';
import {allocationWorklist, assetHistory, exceptionDesk, stationActivity} from '../src/reporting.js';
import {inventoryCapacity, previewSchedule} from '../src/schedule.js';
import {execute} from '../src/station.js';
import {JournalStore} from '../src/state.js';

const early = '2026-10-05T08:00:00.000Z';
const slotStart = '2026-10-05T09:00:00.000Z';
const expiry = '2026-10-05T09:15:00.000Z';
const slotEnd = '2026-10-05T09:30:00.000Z';
const target = '2026-10-05T12:00:00.000Z';
const dueAt = '2026-10-15T12:00:00.000Z';
const profile = {
  kind: 'walker',
  minWidthMm: 450,
  maxWidthMm: 520,
  requiredFeatures: ['brake'],
  loadKg: 100,
};

function actor(role: StaffRole, station = 'east', id = role as string): Actor {
  return {role, id, station};
}

function fixture(t: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), 'desk-test-'));
  const path = join(folder, 'journal.json');
  let store = new JournalStore(path);
  let counter = 0;
  let at = early;
  t.after(() => {
    store.close();
    rmSync(folder, {recursive: true, force: true});
  });
  function command(
    role: StaffRole | Actor,
    action: string,
    input: Record<string, unknown>,
  ) {
    const caller = typeof role === 'string' ? actor(role) : role;
    return execute(store, caller, at, action, {requestId: 'q' + ++counter, ...input});
  }
  function open(id = 'case-1', priority = 'urgent', station = 'east') {
    return command(actor('intake', station), 'openCase', {
      id,
      applicant: {reference: 'person-' + id, contactChannel: 'front desk', district: 'river'},
      requestedKind: 'walker',
      priority,
      targetAt: target,
    });
  }
  function assessed(id = 'case-1', priority = 'urgent', station = 'east') {
    open(id, priority, station);
    return command(actor('assessor', station), 'assess', {
      caseId: id,
      caseVersion: 1,
      profile,
      evidence: 'Measurements entered by the team',
    });
  }
  function asset(id = 'asset-1', widthMm = 500, station = 'east', passed = true) {
    const stock = actor('stock', station);
    command(stock, 'registerAsset', {
      id, serial: 'serial-' + id, kind: 'walker', widthMm,
      loadKg: 190, features: ['brake'],
    });
    return command(stock, 'inspect', {assetId: id, assetVersion: 1, passed, note: 'Frame and brakes checked'});
  }
  function slot(id = 'slot-1', station = 'east', specialist = 'assessor') {
    return command(actor('supervisor', station), 'addSlot', {
      id, specialist, kinds: ['walker'], startsAt: slotStart, endsAt: slotEnd,
    });
  }
  const reservation = {
    caseId: 'case-1', caseVersion: 2, slotId: 'slot-1', slotVersion: 1,
    assetId: 'asset-1', assetVersion: 2,
  };
  function reserve() {
    assessed();
    asset();
    slot();
    return command('intake', 'reserve', reservation);
  }
  function fit() {
    at = slotStart;
    return command('assessor', 'fit', {
      caseId: 'case-1', caseVersion: 3, evidence: 'Adjusted and accepted', satisfactory: true,
    });
  }
  function lend() {
    reserve();
    fit();
    return command('dispatch', 'handover', {
      caseId: 'case-1', caseVersion: 4, receipt: 'delivery-1', serial: 'serial-asset-1', dueAt,
    });
  }
  return {
    get store() {
      return store;
    },
    at: (value: string) => { at = value; },
    reopen: () => {
      store.close();
      store = new JournalStore(path);
    },
    view: () => store.read(),
    path, command, open, assessed, asset, slot, reserve, fit, lend, reservation,
  };
}

function rejects(command: () => unknown, code: string, status?: number): void {
  assert.throws(command, value => value instanceof DeskError &&
    value.code === code && (status === undefined || value.status === status));
}

test('intake stores a single open case for the same station, reference and equipment', t => {
  const f = fixture(t);
  const opened = f.open();
  assert.equal(opened.version, 1);
  assert.equal(opened.status, 'open');
  const original = f.view().cases.get(opened.id);
  assert.equal(original?.applicant.district, 'river');
  assert.equal(original?.openedAt, early);
  const request = {
    id: 'duplicate',
    applicant: original?.applicant,
    priority: 'routine',
    requestedKind: 'walker',
    targetAt: target,
  };
  rejects(() => f.command('intake', 'openCase', request), 'open_case_exists', 409);
  assert.equal(f.view().sequence, 1);
  assert.equal(f.command(actor('intake', 'west'), 'openCase', request).status, 'open');
  assert.equal(f.view().cases.get('duplicate')?.station, 'west');
});

test('assessment cannot use another equipment type or confirm inconsistent measurements', t => {
  const f = fixture(t);
  f.open();
  const input = {caseId: 'case-1', caseVersion: 1, evidence: 'Measured width', profile};
  rejects(() => f.command('assessor', 'assess', {
    ...input, profile: {...profile, kind: 'wheelchair'},
  }), 'kind_conflict', 422);
  rejects(() => f.command('assessor', 'assess', {
    ...input, profile: {...profile, maxWidthMm: 200},
  }), 'invalid_field', 400);
  rejects(() => f.command('assessor', 'assess', {
    ...input, profile: {...profile, requiredFeatures: ['brake', 'brake']},
  }), 'invalid_field', 400);
  assert.equal(f.view().cases.get('case-1')?.status, 'open');
  f.command('assessor', 'assess', input);
  f.command('assessor', 'assess', {...input, caseVersion: 2, profile: {...profile, loadKg: 120}});
  const result = f.view().cases.get('case-1')?.assessment;
  assert.equal(result?.revision, 2);
  assert.equal(result?.loadKg, 120);
  assert.equal(result?.assessor, 'assessor');
});

test('candidate list excludes unavailable assets and returns exact record versions', t => {
  const f = fixture(t);
  f.assessed();
  f.asset('asset-1', 500);
  f.asset('asset-2', 515);
  f.asset('too-wide', 550);
  f.asset('maintenance', 480, 'east', false);
  f.asset('other-station', 480, 'west');
  f.slot();
  const out = candidatePlans(f.view(), actor('intake'), 'case-1', early, 1);
  assert.equal(out.candidates.length, 1);
  assert.equal(out.candidates[0]?.assetId, 'asset-1');
  assert.equal(out.candidates[0]?.assetVersion, 2);
  assert.equal(out.candidates[0]?.slotVersion, 1);
  assert.equal(out.candidates[0]?.spareWidthMm, 50);
  assert.deepEqual(out.assetIssues, {maintenance: 1, width: 1});
  assert.equal(out.truncated, true);
  rejects(() => candidatePlans(f.view(), actor('stock'), 'case-1', early, 1), 'forbidden');
  const late = candidatePlans(f.view(), actor('intake'), 'case-1', slotStart, 1);
  assert.deepEqual(late.candidates, []);
  assert.deepEqual(late.appointmentIssues, {'already-started': 1});
});

test('a stale competing reservation never claims half of an allocation', t => {
  const f = fixture(t);
  f.reserve();
  f.assessed('case-2');
  f.slot('extra', 'east', 'second');
  const sequence = f.view().sequence;
  rejects(() => f.command('intake', 'reserve', {
    ...f.reservation, caseId: 'case-2', slotId: 'extra',
  }), 'stale_version');
  rejects(() => f.command('intake', 'reserve', {
    ...f.reservation, caseId: 'case-2', slotId: 'extra', assetVersion: 3,
  }), 'unavailable');
  assert.equal(f.view().sequence, sequence);
  assert.equal(f.view().slots.get('extra')?.status, 'available');
  assert.equal(f.view().cases.get('case-2')?.status, 'assessed');
  assert.equal(f.view().assets.get('asset-1')?.caseId, 'case-1');
});

test('a specialist cannot double-book across stations and may reuse a cancelled appointment', t => {
  const f = fixture(t);
  f.slot();
  rejects(() => f.slot('other', 'west'), 'overlapping_slots');
  rejects(() => f.command(actor('assessor', 'east', 'visitor'), 'cancelSlot', {
    slotId: 'slot-1', slotVersion: 1, reason: 'Room issue',
  }), 'forbidden');
  f.command('assessor', 'cancelSlot', {
    slotId: 'slot-1', slotVersion: 1, reason: 'Duty change',
  });
  assert.equal(f.slot('other', 'west').status, 'available');
  assert.equal(f.view().slots.get('slot-1')?.caseId, undefined);
  assert.equal(f.view().slots.get('other')?.station, 'west');
  const result = stationCalendar(f.view(), actor('supervisor', 'west'), early, target);
  assert.deepEqual(result.map(item => item.id), ['other']);
});

test('expired reservations return equipment and keep the appointment unusable', t => {
  const f = fixture(t);
  f.reserve();
  const data = {caseId: 'case-1', caseVersion: 3};
  rejects(() => f.command('intake', 'expire', data), 'expiry_not_due');
  const before = exceptionDesk(f.view(), actor('intake'), slotStart);
  assert.deepEqual(before.expiredReservations, []);
  f.at(expiry);
  const due = exceptionDesk(f.view(), actor('intake'), expiry);
  assert.deepEqual(due.expiredReservations.map(row => row.id), ['case-1']);
  assert.equal(f.command('intake', 'expire', data).status, 'assessed');
  const after = f.view();
  assert.equal(after.cases.get('case-1')?.hold, undefined);
  assert.equal(after.assets.get('asset-1')?.status, 'available');
  assert.equal(after.slots.get('slot-1')?.status, 'cancelled');
  rejects(() => f.command('intake', 'expire', data), 'stale_version');
});

test('a case deadline correction releases an appointment the station can no longer honor', t => {
  const f = fixture(t);
  f.reserve();
  const revised = f.command('intake', 'correctCase', {
    caseId: 'case-1', caseVersion: 3, targetAt: expiry, priority: 'urgent',
    contactChannel: 'community desk', reason: 'Applicant can only attend earlier',
  });
  assert.equal(revised.status, 'assessed');
  const view = f.view();
  assert.equal(view.cases.get('case-1')?.assessment?.revision, 1);
  assert.equal(view.cases.get('case-1')?.applicant.contactChannel, 'community desk');
  assert.equal(view.assets.get('asset-1')?.status, 'available');
  assert.equal(view.slots.get('slot-1')?.status, 'available');
  const plans = candidatePlans(view, actor('intake'), 'case-1', early, 12);
  assert.deepEqual(plans.candidates, []);
  assert.equal(plans.appointmentIssues['after-target'], 1);
});

test('a failed fitting consumes the appointment and takes the device out of the pool', t => {
  const f = fixture(t);
  f.reserve();
  const input = {caseId: 'case-1', caseVersion: 3, satisfactory: false, evidence: 'Brake failed'};
  rejects(() => f.command('assessor', 'fit', input), 'appointment_window');
  f.at(slotStart);
  rejects(() => f.command(actor('assessor', 'east', 'other'), 'fit', input), 'forbidden');
  assert.equal(f.command('assessor', 'fit', input).status, 'assessed');
  const view = f.view();
  assert.equal(view.cases.get('case-1')?.fitting?.satisfactory, false);
  assert.equal(view.cases.get('case-1')?.hold, undefined);
  assert.equal(view.assets.get('asset-1')?.status, 'inspection');
  assert.equal(view.assets.get('asset-1')?.caseId, undefined);
  assert.equal(view.slots.get('slot-1')?.status, 'used');
});

test('withdrawal during a loan holds returned stock even after a successful inspection', t => {
  const f = fixture(t);
  f.lend();
  assert.equal(f.command('supervisor', 'withdrawAsset', {
    assetId: 'asset-1', assetVersion: 4, notice: 'NB-1', reason: 'Cracked fittings in related stock',
  }).status, 'on-loan');
  const custody = custodyDesk(f.view(), actor('dispatch'), dueAt);
  assert.equal(custody.items[0]?.withdrawalNotice, 'NB-1');
  assert.equal(custody.items[0]?.status, 'overdue');
  assert.equal(custody.knownOverdue, 1);
  f.at(dueAt);
  const returnData = {
    caseId: 'case-1', caseVersion: 5, serial: 'serial-asset-1', receipt: 'return-1', condition: 'clear',
  };
  rejects(() => f.command('dispatch', 'acceptReturn', {...returnData, receipt: 'delivery-1'}), 'receipt_exists');
  f.command('dispatch', 'acceptReturn', returnData);
  assert.equal(custodyDesk(f.view(), actor('stock'), dueAt).awaitingInspection, 1);
  f.command('stock', 'clearReturn', {caseId: 'case-1', caseVersion: 6, passed: true, note: 'Received intact'});
  assert.equal(f.view().assets.get('asset-1')?.status, 'maintenance');
  assert.equal(f.view().assets.get('asset-1')?.caseId, undefined);
  assert.equal(receiptLookup(f.view(), actor('stock'), 'return-1').caseStatus, 'closed');
  assert.equal(receiptLookup(f.view(), actor('dispatch'), 'delivery-1').kind, 'handover');
  rejects(() => f.command('stock', 'sendToInspection', {
    assetId: 'asset-1', assetVersion: 7, reason: 'Try to bypass supervisor',
  }), 'asset_state');
  rejects(() => f.command('supervisor', 'clearWithdrawal', {
    assetId: 'asset-1', assetVersion: 7, notice: 'wrong', reason: 'Checked',
  }), 'withdrawal_mismatch');
  f.command('supervisor', 'clearWithdrawal', {
    assetId: 'asset-1', assetVersion: 7, notice: 'NB-1', reason: 'Inspected known batch',
  });
  assert.equal(f.view().assets.get('asset-1')?.status, 'inspection');
  f.command('stock', 'inspect', {assetId: 'asset-1', assetVersion: 8, passed: true, note: 'Released'});
  assert.equal(f.view().assets.get('asset-1')?.status, 'available');
});

test('withdrawal of a reserved asset releases the slot before delivery', t => {
  const f = fixture(t);
  f.reserve();
  const result = f.command('supervisor', 'withdrawAsset', {
    assetId: 'asset-1', assetVersion: 3, notice: 'NB-2', reason: 'Loose latch',
  });
  assert.equal(result.status, 'maintenance');
  const view = f.view();
  assert.equal(view.cases.get('case-1')?.status, 'assessed');
  assert.equal(view.slots.get('slot-1')?.status, 'available');
  assert.equal(view.slots.get('slot-1')?.caseId, undefined);
  assert.equal(view.assets.get('asset-1')?.withdrawal?.code, 'NB-2');
  assert.equal(assetHistory(view, actor('stock'), 'asset-1').at(-1)?.action, 'asset-withdrawn');
  const capacity = inventoryCapacity(view, actor('intake'));
  assert.equal(capacity.byKind[0]?.inMaintenance, 1);
  assert.equal(capacity.byKind[0]?.unavailableByNotice, 1);
});

test('redirection frees the old station resources and creates an intake at an eligible destination', t => {
  const f = fixture(t);
  f.reserve();
  const transfer = {caseId: 'case-1', caseVersion: 3, station: 'west', reason: 'Travel arrangement'};
  rejects(() => f.command('supervisor', 'redirect', transfer), 'redirect_unavailable');
  f.slot('west-1', 'west', 'west-specialist');
  assert.equal(f.command('supervisor', 'redirect', transfer).status, 'open');
  const view = f.view();
  assert.equal(view.slots.get('slot-1')?.status, 'available');
  assert.equal(view.assets.get('asset-1')?.status, 'available');
  assert.equal(view.cases.get('case-1')?.assessment, undefined);
  rejects(() => caseDetail(view, actor('intake'), 'case-1', early), 'not_found', 404);
  assert.equal(caseDetail(view, actor('intake', 'west'), 'case-1', early).applicant.contactChannel, 'front desk');
  assert.equal(caseDetail(view, actor('assessor', 'west'), 'case-1', early).applicant.reference, 'person-case-1');
  assert.equal('contactChannel' in caseDetail(view, actor('assessor', 'west'), 'case-1', early).applicant, false);
  const range = {from: early, until: target};
  const east = stationActivity(view, actor('supervisor'), range, seq => f.store.readAt(seq));
  const west = stationActivity(view, actor('supervisor', 'west'), range, seq => f.store.readAt(seq));
  assert.equal(east.kinds[0]?.opened, 1);
  assert.equal(east.kinds[0]?.redirectedOut, 1);
  assert.equal(west.kinds[0]?.redirectedIn, 1);
  assert.equal(west.kinds[0]?.active, 1);
});

test('planning does not mutate state and shows resource collisions between candidates', t => {
  const f = fixture(t);
  f.assessed('routine', 'routine');
  f.assessed('urgent');
  f.open('needs-assessment');
  f.asset();
  f.slot();
  const old = f.view().sequence;
  const plan = previewSchedule(f.view(), actor('supervisor'), early, 10);
  assert.equal(plan.proposed[0]?.caseId, 'urgent');
  assert.equal(plan.proposed[0]?.assetVersion, 2);
  assert.equal(plan.waiting[0]?.caseId, 'routine');
  assert.equal(plan.waiting[0]?.reason, 'already-proposed');
  assert.equal(plan.unassessed, 1);
  const limit = previewSchedule(f.view(), actor('supervisor'), early, 1);
  assert.equal(limit.additionalWaiting, 1);
  const work = workQueue(f.view(), actor('intake'), early);
  assert.equal(work.find(card => card.id === 'needs-assessment')?.nextAction, 'assess');
  const exportText = allocationWorklist(f.view(), actor('intake'), early);
  assert.match(exportText, /"urgent","walker","urgent"/);
  assert.ok(!exportText.includes('needs-assessment'));
  assert.ok(!exportText.includes('front desk'));
  assert.equal(f.view().sequence, old);
});

test('persisted command receipt remains stable and is independent of JSON key order', t => {
  const f = fixture(t);
  const applicant = {reference: 'person-1', contactChannel: 'front desk', district: 'river'};
  const form = {id: 'c', requestedKind: 'walker', applicant, targetAt: target, priority: 'routine'};
  const first = f.command('intake', 'openCase', {requestId: 'external-1', ...form});
  f.reopen();
  const retry = f.command('intake', 'openCase', {
    priority: 'routine', targetAt: target, applicant: {
      district: applicant.district, contactChannel: applicant.contactChannel, reference: applicant.reference,
    },
    id: 'c', requestedKind: 'walker', requestId: 'external-1',
  });
  assert.deepEqual(retry, first);
  assert.equal(f.view().sequence, 1);
  rejects(() => f.command('intake', 'openCase', {
    ...form, requestId: 'external-1', priority: 'urgent',
  }), 'request_reused');
  assert.equal(f.view().audits.length, 1);
  assert.deepEqual([...f.store.readAt(0).cases.values()], []);
  assert.throws(() => new JournalStore(f.path), /Another process/);
});

test('storage rejects an out-of-order copy and releases its own process lock', t => {
  const f = fixture(t);
  f.open();
  const saved = readFileSync(f.path, 'utf8');
  const corrupt = JSON.parse(saved);
  corrupt.entries[0].sequence = 7;
  f.store.close();
  writeFileSync(f.path, JSON.stringify(corrupt));
  assert.throws(() => new JournalStore(f.path), /out-of-order/);
  writeFileSync(f.path, saved);
  const recovered = new JournalStore(f.path);
  try {
    assert.equal(recovered.read().sequence, 1);
    assert.equal(recovered.read().cases.get('case-1')?.status, 'open');
  } finally {
    recovered.close();
  }
});
