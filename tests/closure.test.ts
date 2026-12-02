import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtempSync, rmSync} from 'node:fs';
import {once} from 'node:events';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {AddressInfo} from 'node:net';
import {test} from 'node:test';
import type {TestContext} from 'node:test';
import {DeskError} from '../src/contracts.js';
import type {Actor, StaffRole} from '../src/contracts.js';
import {execute} from '../src/station.js';
import {JournalStore} from '../src/state.js';
import {closureDesk, matchBackfill} from '../src/closure.js';
import {StaffAccounts, stationServer} from '../src/http.js';

const SETUP = '2026-10-05T07:50:00.000Z';
const CL_START = '2026-10-05T08:30:00.000Z';
const CL_END = '2026-10-05T12:00:00.000Z';
const AT_DECLARE = '2026-10-05T08:50:00.000Z';
const PROFILE = {
  kind: 'walker' as const, minWidthMm: 450, maxWidthMm: 520, loadKg: 100, requiredFeatures: ['brake'],
};
const WINDOW_DAY6 = [{startsAt: '2026-10-06T00:00:00.000Z', endsAt: '2026-10-06T23:59:59.999Z'}];
const WINDOW_DAY8 = [{startsAt: '2026-10-08T00:00:00.000Z', endsAt: '2026-10-08T23:59:59.999Z'}];
const WINDOW_WEEK = [{startsAt: '2026-10-05T00:00:00.000Z', endsAt: '2026-10-10T23:59:59.999Z'}];

function actor(role: StaffRole, station = 'east', id = role as string): Actor {
  return {role, id, station};
}

function rejects(command: () => unknown, code: string, status?: number): void {
  assert.throws(command, value => value instanceof DeskError &&
    value.code === code && (status === undefined || value.status === status),
  `expected ${code}`);
}

interface Fixture {
  cmd: (role: StaffRole | Actor, action: string, input: Record<string, unknown>) => any;
  setAt: (value: string) => void;
  view: () => ReturnType<JournalStore['read']>;
  reopen: () => void;
  path: string;
}

function fixture(t: TestContext): Fixture {
  const folder = mkdtempSync(join(tmpdir(), 'closure-test-'));
  const path = join(folder, 'journal.json');
  let store = new JournalStore(path);
  let counter = 0;
  let at = SETUP;
  t.after(() => {
    store.close();
    rmSync(folder, {recursive: true, force: true});
  });
  return {
    path,
    setAt: value => { at = value; },
    view: () => store.read(),
    reopen: () => {
      store.close();
      store = new JournalStore(path);
    },
    cmd(role, action, input) {
      const caller = typeof role === 'string' ? actor(role) : role;
      return execute(store, caller, at, action, {requestId: 'q' + ++counter, ...input});
    },
  };
}

function openCase(f: Fixture, id: string, options: {priority?: 'routine' | 'urgent'; windows?: unknown} = {}) {
  f.cmd('intake', 'openCase', {
    id,
    applicant: {reference: 'ref-' + id, contactChannel: 'phone-' + id, district: 'river'},
    requestedKind: 'walker',
    priority: options.priority ?? 'routine',
    targetAt: '2026-10-10T12:00:00.000Z',
    ...(options.windows ? {reachable: options.windows} : {}),
  });
  f.cmd('assessor', 'assess', {caseId: id, caseVersion: 1, profile: PROFILE, evidence: 'Measured'});
}

function addAsset(f: Fixture, id: string, widthMm = 500) {
  f.cmd('stock', 'registerAsset', {
    id, serial: 'serial-' + id, kind: 'walker', widthMm, loadKg: 190, features: ['brake'],
  });
  f.cmd('stock', 'inspect', {assetId: id, assetVersion: 1, passed: true, note: 'Checked'});
}

function addSlot(f: Fixture, id: string, startsAt: string, endsAt: string, specialist = 'assessor') {
  f.cmd('supervisor', 'addSlot', {id, specialist, kinds: ['walker'], startsAt, endsAt});
}

function reserve(f: Fixture, caseId: string, assetId: string, slotId: string) {
  const view = f.view();
  const item = view.cases.get(caseId)!;
  const asset = view.assets.get(assetId)!;
  const slot = view.slots.get(slotId)!;
  return f.cmd('intake', 'reserve', {
    caseId, caseVersion: item.version, assetId, assetVersion: asset.version,
    slotId, slotVersion: slot.version,
  });
}

function caseVersion(f: Fixture, id: string): number {
  return f.view().cases.get(id)!.version;
}

function offerVersion(f: Fixture, id: string): number {
  return f.view().offers.get(id)!.version;
}

test('closure marks only unstarted reservations inside the interval and keeps fittings queryable', t => {
  const f = fixture(t);
  openCase(f, 'c-a', {priority: 'urgent'});
  openCase(f, 'c-b');
  openCase(f, 'c-d');
  addAsset(f, 'a1');
  addAsset(f, 'a2', 490);
  addAsset(f, 'a-d', 480);
  addSlot(f, 's-a', '2026-10-05T09:10:00.000Z', '2026-10-05T09:40:00.000Z');
  addSlot(f, 's-b', '2026-10-05T09:50:00.000Z', '2026-10-05T10:20:00.000Z');
  addSlot(f, 's-d', '2026-10-05T08:40:00.000Z', '2026-10-05T09:10:00.000Z');
  reserve(f, 'c-a', 'a1', 's-a');
  reserve(f, 'c-b', 'a2', 's-b');
  reserve(f, 'c-d', 'a-d', 's-d');

  // The c-d fitting already happened inside the would-be closure window.
  f.setAt('2026-10-05T08:42:00.000Z');
  f.cmd('assessor', 'fit', {
    caseId: 'c-d', caseVersion: caseVersion(f, 'c-d'), satisfactory: true, evidence: 'Fitted at the desk',
  });
  const fittedVersion = caseVersion(f, 'c-d');
  const fittedSequence = f.view().sequence;

  f.setAt(AT_DECLARE);
  const declared = f.cmd('intake', 'declareClosure', {
    id: 'cl-1', startsAt: CL_START, endsAt: CL_END, reason: 'Power outage and staff shortage',
  });
  assert.equal(declared.status, 'declared');
  const affectedIds = declared.affected.map((row: any) => row.caseId).sort();
  assert.deepEqual(affectedIds, ['c-a', 'c-b']);
  assert.equal(declared.affected[0].orderSeq > 0, true);

  const view = f.view();
  assert.equal(view.cases.get('c-a')?.status, 'reserved');
  assert.equal(view.cases.get('c-a')?.closureId, 'cl-1');
  assert.ok(view.cases.get('c-a')?.orderSeq);
  assert.equal(view.cases.get('c-a')?.hold?.slotId, 's-a');
  assert.equal(view.slots.get('s-a')?.status, 'held');
  assert.equal(view.slots.get('s-a')?.closureId, 'cl-1');
  assert.equal(view.assets.get('a1')?.status, 'held');
  assert.equal(view.assets.get('a1')?.caseId, 'c-a');

  // The completed fitting is untouched and still visible.
  assert.equal(f.view().cases.get('c-d')?.version, fittedVersion);
  assert.equal(f.view().cases.get('c-d')?.status, 'fitting');
  assert.equal(f.view().cases.get('c-d')?.fitting?.satisfactory, true);
  assert.equal(f.view().slots.get('s-d')?.status, 'used');
  assert.equal(f.view().sequence, fittedSequence + 1);
  const history = view.audits.filter(event => event.metadata.caseId === 'c-d').map(event => event.action);
  assert.ok(history.includes('fitting-registered'));
  assert.ok(!history.includes('closure-impact'));

  // Overlapping closures are rejected and leave no trace.
  const sequence = f.view().sequence;
  rejects(() => f.cmd('supervisor', 'openClosure', {
    id: 'cl-2', startsAt: '2026-10-05T10:00:00.000Z', endsAt: '2026-10-05T11:00:00.000Z', reason: 'overlap',
  }), 'closure_overlap');
  assert.equal(f.view().sequence, sequence);

  // A closure that is already over cannot be recorded.
  rejects(() => f.cmd('intake', 'declareClosure', {
    id: 'cl-old', startsAt: '2026-10-04T08:00:00.000Z', endsAt: '2026-10-04T10:00:00.000Z', reason: 'past',
  }), 'invalid_time', 422);
});

test('reschedule offer locks a reachable backup slot until acceptance and settles as reschedule', t => {
  const f = fixture(t);
  openCase(f, 'c-a', {windows: WINDOW_DAY6});
  openCase(f, 'c-y');
  addAsset(f, 'a1');
  addAsset(f, 'ay');
  addSlot(f, 's-a', '2026-10-05T09:00:00.000Z', '2026-10-05T09:30:00.000Z');
  addSlot(f, 's-new', '2026-10-06T09:00:00.000Z', '2026-10-06T09:30:00.000Z');
  addSlot(f, 's-x', '2026-10-07T09:00:00.000Z', '2026-10-07T09:30:00.000Z');
  reserve(f, 'c-a', 'a1', 's-a');

  f.setAt(AT_DECLARE);
  f.cmd('intake', 'declareClosure', {id: 'cl-1', startsAt: CL_START, endsAt: CL_END, reason: 'Closure'});

  // A backup outside the registered reachable window is refused.
  rejects(() => f.cmd('intake', 'offerReschedule', {
    id: 'of-bad', caseId: 'c-a', caseVersion: caseVersion(f, 'c-a'),
    slotId: 's-x', slotVersion: f.view().slots.get('s-x')!.version,
    deadlineAt: '2026-10-05T18:00:00.000Z',
  }), 'unreachable_slot', 422);

  const offered = f.cmd('intake', 'offerReschedule', {
    id: 'of-1', caseId: 'c-a', caseVersion: caseVersion(f, 'c-a'),
    slotId: 's-new', slotVersion: f.view().slots.get('s-new')!.version,
    deadlineAt: '2026-10-05T18:00:00.000Z',
  });
  assert.equal(offered.status, 'pending');
  let view = f.view();
  assert.equal(view.slots.get('s-new')?.status, 'offered');
  assert.equal(view.slots.get('s-new')?.offerId, 'of-1');
  assert.equal(view.slots.get('s-new')?.caseId, 'c-a');
  assert.equal(view.cases.get('c-a')?.pendingOfferId, 'of-1');
  // The original equipment stays held by the family.
  assert.equal(view.assets.get('a1')?.status, 'held');
  assert.equal(view.assets.get('a1')?.caseId, 'c-a');
  // A second pending offer for the same family is refused.
  rejects(() => f.cmd('intake', 'offerReschedule', {
    id: 'of-2', caseId: 'c-a', caseVersion: caseVersion(f, 'c-a'),
    slotId: 's-x', slotVersion: f.view().slots.get('s-x')!.version,
    deadlineAt: '2026-10-05T18:00:00.000Z',
  }), 'offer_pending');

  // The locked slot cannot be confirmed by a stale preview-style reserve.
  rejects(() => f.cmd('intake', 'reserve', {
    caseId: 'c-y', caseVersion: caseVersion(f, 'c-y'), assetId: 'ay',
    assetVersion: f.view().assets.get('ay')!.version, slotId: 's-new',
    slotVersion: f.view().slots.get('s-new')!.version,
  }), 'unavailable');

  // Accept before the deadline; the actual current state is re-validated.
  f.setAt('2026-10-05T10:00:00.000Z');
  const accepted = f.cmd('intake', 'acceptReschedule', {
    offerId: 'of-1', offerVersion: offerVersion(f, 'of-1'), caseVersion: caseVersion(f, 'c-a'),
  });
  assert.equal(accepted.status, 'accepted');
  assert.equal(accepted.resolution, 'rescheduled');
  view = f.view();
  const item = view.cases.get('c-a')!;
  assert.equal(item.status, 'reserved');
  assert.equal(item.hold?.slotId, 's-new');
  assert.equal(item.hold?.assetId, 'a1');
  assert.equal(item.pendingOfferId, undefined);
  assert.equal(item.settlement?.type, 'reschedule');
  assert.equal(item.settlement?.offerId, 'of-1');
  assert.equal(view.slots.get('s-new')?.status, 'held');
  assert.equal(view.slots.get('s-new')?.offerId, undefined);
  assert.equal(view.slots.get('s-a')?.status, 'cancelled');
  assert.equal(view.slots.get('s-a')?.caseId, undefined);
  assert.equal(view.offers.get('of-1')?.status, 'accepted');

  // Accepting twice is a state conflict, not a second promise.
  rejects(() => f.cmd('intake', 'acceptOffer', {
    offerId: 'of-1', offerVersion: offerVersion(f, 'of-1'), caseVersion: caseVersion(f, 'c-a'),
  }), 'offer_state');

  const desk = closureDesk(f.view(), actor('intake'), '2026-10-05T10:01:00.000Z');
  const contact = desk.contacts.find(row => row.caseId === 'c-a')!;
  assert.equal(contact.state, 'rescheduled');
  assert.equal(contact.contactChannel, 'phone-c-a');
  assert.equal(desk.counts.rescheduled, 1);
  assert.deepEqual(desk.settlements.map(row => [row.caseId, row.resolvedAs]), [['c-a', 'reschedule']]);

  // State and invariants survive a journal reopen.
  f.reopen();
  const reopened = closureDesk(f.view(), actor('intake'), '2026-10-05T10:01:00.000Z');
  assert.equal(reopened.counts.rescheduled, 1);
  assert.equal(f.view().slots.get('s-new')?.status, 'held');
});

test('reject and deadline expiry genuinely release the proposed slot', t => {
  const f = fixture(t);
  openCase(f, 'c-a', {windows: WINDOW_WEEK});
  addAsset(f, 'a1');
  addSlot(f, 's-a', '2026-10-05T09:00:00.000Z', '2026-10-05T09:30:00.000Z');
  addSlot(f, 's-new', '2026-10-06T09:00:00.000Z', '2026-10-06T09:30:00.000Z');
  addSlot(f, 's-new2', '2026-10-07T09:00:00.000Z', '2026-10-07T09:30:00.000Z');
  reserve(f, 'c-a', 'a1', 's-a');
  f.setAt(AT_DECLARE);
  f.cmd('intake', 'declareClosure', {id: 'cl-1', startsAt: CL_START, endsAt: CL_END, reason: 'Closure'});

  f.cmd('intake', 'offerReschedule', {
    id: 'of-1', caseId: 'c-a', caseVersion: caseVersion(f, 'c-a'),
    slotId: 's-new', slotVersion: f.view().slots.get('s-new')!.version,
    deadlineAt: '2026-10-05T10:00:00.000Z',
  });
  f.setAt('2026-10-05T09:30:00.000Z');
  const rejected = f.cmd('intake', 'rejectReschedule', {
    offerId: 'of-1', offerVersion: offerVersion(f, 'of-1'), caseVersion: caseVersion(f, 'c-a'), reason: 'Cannot travel',
  });
  assert.equal(rejected.status, 'rejected');
  assert.equal(f.view().slots.get('s-new')?.status, 'available');
  assert.equal(f.view().slots.get('s-new')?.offerId, undefined);
  assert.equal(f.view().cases.get('c-a')?.pendingOfferId, undefined);
  // The original allocation and equipment are untouched.
  assert.equal(f.view().cases.get('c-a')?.hold?.slotId, 's-a');
  assert.equal(f.view().assets.get('a1')?.status, 'held');

  // A new offer with a later deadline; acceptance after the deadline is refused.
  f.setAt('2026-10-05T10:00:00.000Z');
  f.cmd('intake', 'offerReschedule', {
    id: 'of-2', caseId: 'c-a', caseVersion: caseVersion(f, 'c-a'),
    slotId: 's-new2', slotVersion: f.view().slots.get('s-new2')!.version,
    deadlineAt: '2026-10-05T11:00:00.000Z',
  });
  f.setAt('2026-10-05T11:30:00.000Z');
  rejects(() => f.cmd('intake', 'acceptOffer', {
    offerId: 'of-2', offerVersion: offerVersion(f, 'of-2'), caseVersion: caseVersion(f, 'c-a'),
  }), 'offer_deadline');
  rejects(() => f.cmd('intake', 'expireOffer', {
    offerId: 'of-2', offerVersion: 999,
  }), 'stale_version');
  const expired = f.cmd('intake', 'expireOffer', {
    offerId: 'of-2', offerVersion: offerVersion(f, 'of-2'),
  });
  assert.equal(expired.status, 'expired');
  assert.equal(f.view().offers.get('of-2')?.status, 'expired');
  assert.equal(f.view().slots.get('s-new2')?.status, 'available');
  // Expiring again is a state conflict.
  rejects(() => f.cmd('intake', 'expireOffer', {
    offerId: 'of-2', offerVersion: offerVersion(f, 'of-2'),
  }), 'offer_state');
});

test('withdrawing the original asset voids the issued offer but keeps the family order until replacement', t => {
  const f = fixture(t);
  openCase(f, 'c-a', {windows: WINDOW_DAY6});
  addAsset(f, 'a1');
  addAsset(f, 'a-replace', 505);
  addSlot(f, 's-a', '2026-10-05T09:00:00.000Z', '2026-10-05T09:30:00.000Z');
  addSlot(f, 's-new', '2026-10-06T09:00:00.000Z', '2026-10-06T09:30:00.000Z');
  reserve(f, 'c-a', 'a1', 's-a');
  f.setAt(AT_DECLARE);
  f.cmd('intake', 'declareClosure', {id: 'cl-1', startsAt: CL_START, endsAt: CL_END, reason: 'Closure'});
  const orderSeq = f.view().cases.get('c-a')!.orderSeq!;
  f.cmd('intake', 'offerReschedule', {
    id: 'of-1', caseId: 'c-a', caseVersion: caseVersion(f, 'c-a'),
    slotId: 's-new', slotVersion: f.view().slots.get('s-new')!.version,
    deadlineAt: '2026-10-05T18:00:00.000Z',
  });

  // The original equipment is停用 while the offer is pending.
  f.setAt('2026-10-05T10:30:00.000Z');
  const withdrawn = f.cmd('supervisor', 'withdrawAsset', {
    assetId: 'a1', assetVersion: f.view().assets.get('a1')!.version,
    notice: 'NB-9', reason: 'Frame crack found in batch',
  });
  assert.equal(withdrawn.status, 'maintenance');
  const view = f.view();
  assert.equal(view.offers.get('of-1')?.status, 'voided');
  assert.equal(view.offers.get('of-1')?.reason, 'asset-withdrawn:NB-9');
  assert.equal(view.slots.get('s-new')?.status, 'available');
  assert.equal(view.slots.get('s-new')?.offerId, undefined);
  assert.equal(view.slots.get('s-a')?.status, 'cancelled');
  assert.equal(view.assets.get('a1')?.status, 'maintenance');
  assert.equal(view.assets.get('a1')?.withdrawal?.code, 'NB-9');
  const detached = view.cases.get('c-a')!;
  assert.equal(detached.status, 'assessed');
  assert.equal(detached.hold, undefined);
  assert.equal(detached.pendingOfferId, undefined);
  assert.equal(detached.closureId, 'cl-1');
  assert.equal(detached.orderSeq, orderSeq);
  assert.equal(detached.preservedOrder, orderSeq);
  const desk = closureDesk(f.view(), actor('intake'), '2026-10-05T10:31:00.000Z');
  assert.equal(desk.contacts.find(row => row.caseId === 'c-a')?.state, 'awaiting-asset');

  // A replacement asset is already inspected by addAsset; issue the new offer.
  const reoffered = f.cmd('intake', 'offerReschedule', {
    id: 'of-2', caseId: 'c-a', caseVersion: caseVersion(f, 'c-a'),
    assetId: 'a-replace', assetVersion: f.view().assets.get('a-replace')!.version,
    slotId: 's-new', slotVersion: f.view().slots.get('s-new')!.version,
    deadlineAt: '2026-10-05T17:00:00.000Z',
  });
  assert.equal(reoffered.status, 'pending');
  assert.equal(f.view().assets.get('a-replace')?.status, 'held');
  assert.equal(f.view().assets.get('a-replace')?.caseId, 'c-a');

  f.setAt('2026-10-05T11:00:00.000Z');
  const accepted = f.cmd('intake', 'acceptOffer', {
    offerId: 'of-2', offerVersion: offerVersion(f, 'of-2'), caseVersion: caseVersion(f, 'c-a'),
  });
  assert.equal(accepted.resolution, 'rescheduled');
  const finalCase = f.view().cases.get('c-a')!;
  assert.equal(finalCase.status, 'reserved');
  assert.equal(finalCase.hold?.assetId, 'a-replace');
  assert.equal(finalCase.hold?.slotId, 's-new');
  assert.equal(finalCase.settlement?.type, 'reschedule');
  assert.equal(finalCase.settlement?.offerId, 'of-2');
  f.reopen();
  assert.equal(f.view().cases.get('c-a')?.hold?.assetId, 'a-replace');
});

test('the original asset can be re-confirmed after clearance and closure blocks on-site fitting', t => {
  const f = fixture(t);
  openCase(f, 'c-a', {windows: WINDOW_WEEK});
  addAsset(f, 'a1');
  addSlot(f, 's-a', '2026-10-05T09:00:00.000Z', '2026-10-05T09:30:00.000Z');
  addSlot(f, 's-new', '2026-10-06T09:00:00.000Z', '2026-10-06T09:30:00.000Z');
  reserve(f, 'c-a', 'a1', 's-a');
  f.setAt(AT_DECLARE);
  f.cmd('intake', 'declareClosure', {id: 'cl-1', startsAt: CL_START, endsAt: CL_END, reason: 'Closure'});

  // Even inside the normal arrival window, a closure-blocked fitting is refused.
  f.setAt('2026-10-05T09:05:00.000Z');
  rejects(() => f.cmd('assessor', 'fit', {
    caseId: 'c-a', caseVersion: caseVersion(f, 'c-a'), satisfactory: true, evidence: 'attempt',
  }), 'closure_closed', 409);

  // Withdraw the original equipment, clear the notice and re-inspect it.
  f.setAt('2026-10-05T10:00:00.000Z');
  f.cmd('supervisor', 'withdrawAsset', {
    assetId: 'a1', assetVersion: f.view().assets.get('a1')!.version, notice: 'NB-7', reason: 'Batch check',
  });
  f.cmd('supervisor', 'clearWithdrawal', {
    assetId: 'a1', assetVersion: f.view().assets.get('a1')!.version, notice: 'NB-7', reason: 'Cleared',
  });
  f.cmd('stock', 'inspect', {
    assetId: 'a1', assetVersion: f.view().assets.get('a1')!.version, passed: true, note: 'Re-released',
  });
  assert.equal(f.view().assets.get('a1')?.status, 'available');

  // The same original equipment is re-confirmed and a new reschedule is issued.
  const offered = f.cmd('intake', 'offerReschedule', {
    id: 'of-1', caseId: 'c-a', caseVersion: caseVersion(f, 'c-a'),
    assetId: 'a1', assetVersion: f.view().assets.get('a1')!.version,
    slotId: 's-new', slotVersion: f.view().slots.get('s-new')!.version,
    deadlineAt: '2026-10-05T18:00:00.000Z',
  });
  assert.equal(offered.status, 'pending');
  assert.equal(f.view().assets.get('a1')?.status, 'held');
  f.setAt('2026-10-05T11:00:00.000Z');
  const accepted = f.cmd('intake', 'acceptOffer', {
    offerId: 'of-1', offerVersion: offerVersion(f, 'of-1'), caseVersion: caseVersion(f, 'c-a'),
  });
  assert.equal(accepted.resolution, 'rescheduled');
  assert.equal(f.view().cases.get('c-a')?.hold?.assetId, 'a1');
  assert.equal(f.view().cases.get('c-a')?.hold?.slotId, 's-new');
  f.reopen();
  assert.equal(f.view().cases.get('c-a')?.settlement?.type, 'reschedule');
});

test('slot-first backfill skips unreachable top households and never double-occupies', t => {
  const f = fixture(t);
  openCase(f, 'w-one', {priority: 'routine', windows: WINDOW_DAY8});
  openCase(f, 'w-two', {priority: 'routine', windows: WINDOW_WEEK});
  addAsset(f, 'b1');
  addAsset(f, 'b2', 510);
  addSlot(f, 's-early', '2026-10-06T09:00:00.000Z', '2026-10-06T09:30:00.000Z');
  addSlot(f, 's-late', '2026-10-08T09:00:00.000Z', '2026-10-08T09:30:00.000Z');

  f.cmd('intake', 'joinWaitlist', {
    id: 'wl-1', caseId: 'w-one', caseVersion: caseVersion(f, 'w-one'), windows: WINDOW_DAY8,
  });
  f.cmd('intake', 'joinWaitlist', {
    id: 'wl-2', caseId: 'w-two', caseVersion: caseVersion(f, 'w-two'), windows: WINDOW_WEEK,
  });

  // Pure preview already applies the skip rule.
  const preview = matchBackfill(f.view(), actor('intake'), SETUP, 20);
  assert.deepEqual(preview.assignments.map(row => [row.waitlistId, row.slotId]), [
    ['wl-2', 's-early'], ['wl-1', 's-late'],
  ]);

  const batch = f.cmd('intake', 'backfillWaitlist', {
    id: 'bf-1', limit: 10, deadlineAt: '2026-10-05T20:00:00.000Z',
  });
  assert.equal(batch.status, 'issued');
  assert.equal(batch.offers.length, 2);
  const byEntry = Object.fromEntries(batch.offers.map((offer: any) => [offer.waitlistId, offer]));
  assert.equal(byEntry['wl-2'].slotId, 's-early');
  assert.equal(byEntry['wl-1'].slotId, 's-late');

  const view = f.view();
  assert.equal(view.slots.get('s-early')?.status, 'offered');
  assert.equal(view.slots.get('s-late')?.status, 'offered');
  assert.equal(view.assets.get('b1')?.status, 'held');
  assert.equal(view.assets.get('b1')?.caseId, 'w-two');
  assert.equal(view.assets.get('b2')?.caseId, 'w-one');
  assert.equal(view.waitlist.get('wl-1')?.status, 'offered');
  assert.equal(view.waitlist.get('wl-2')?.status, 'offered');

  // The same household cannot join twice and the matcher sees no waiting rows.
  rejects(() => f.cmd('intake', 'joinWaitlist', {
    id: 'wl-dup', caseId: 'w-one', caseVersion: caseVersion(f, 'w-one'),
  }), 'waitlist_exists');
  assert.equal(matchBackfill(f.view(), actor('intake'), SETUP, 20).considered, 0);

  // Accept both replies; each family ends with exactly one allocation.
  f.setAt('2026-10-05T12:00:00.000Z');
  const acceptTwo = f.cmd('intake', 'acceptBackfill', {
    offerId: byEntry['wl-2'].offerId,
    offerVersion: offerVersion(f, byEntry['wl-2'].offerId),
    caseVersion: caseVersion(f, 'w-two'),
  });
  assert.equal(acceptTwo.resolution, 'backfilled');
  const acceptOne = f.cmd('intake', 'acceptBackfill', {
    offerId: byEntry['wl-1'].offerId,
    offerVersion: offerVersion(f, byEntry['wl-1'].offerId),
    caseVersion: caseVersion(f, 'w-one'),
  });
  assert.equal(acceptOne.resolution, 'backfilled');

  const after = f.view();
  assert.equal(after.cases.get('w-two')?.hold?.slotId, 's-early');
  assert.equal(after.cases.get('w-one')?.hold?.slotId, 's-late');
  assert.equal(after.cases.get('w-two')?.settlement?.type, 'backfill');
  assert.equal(after.waitlist.get('wl-2')?.status, 'fulfilled');
  assert.equal(after.waitlist.get('wl-1')?.status, 'fulfilled');
  const desk = closureDesk(f.view(), actor('intake'), '2026-10-05T12:01:00.000Z');
  assert.equal(desk.counts.backfilled, 2);
  assert.equal(desk.counts.waitingHouseholds, 0);
  assert.equal(desk.counts.reopenableSlots, 0);
  f.reopen();
  assert.equal(closureDesk(f.view(), actor('intake'), '2026-10-05T12:01:00.000Z').counts.backfilled, 2);
});

test('closure extension voids a colliding pending backfill offer and cannot double-promise', t => {
  const f = fixture(t);
  openCase(f, 'w-one', {windows: WINDOW_WEEK});
  addAsset(f, 'b1');
  addSlot(f, 's1', '2026-10-06T09:00:00.000Z', '2026-10-06T09:30:00.000Z');
  f.cmd('intake', 'joinWaitlist', {id: 'wl-1', caseId: 'w-one', caseVersion: caseVersion(f, 'w-one'), windows: WINDOW_WEEK});
  const batch = f.cmd('intake', 'backfillWaitlist', {deadlineAt: '2026-10-05T20:00:00.000Z'});
  const offerId = batch.offers[0].offerId as string;

  f.setAt(AT_DECLARE);
  f.cmd('intake', 'declareClosure', {
    id: 'cl-1', startsAt: '2026-10-05T08:30:00.000Z', endsAt: '2026-10-05T09:30:00.000Z', reason: 'Morning closure',
  });
  // Extending the closure across the pending offer slot voids the offer.
  f.cmd('supervisor', 'extendClosure', {
    closureId: 'cl-1', closureVersion: f.view().closures.get('cl-1')!.version,
    endsAt: '2026-10-06T12:00:00.000Z', reason: 'Repairs took longer',
  });
  assert.equal(f.view().offers.get(offerId)?.status, 'voided');
  assert.equal(f.view().slots.get('s1')?.status, 'cancelled');
  assert.equal(f.view().assets.get('b1')?.status, 'available');
  assert.equal(f.view().waitlist.get('wl-1')?.status, 'waiting');
  rejects(() => f.cmd('intake', 'acceptOffer', {
    offerId, offerVersion: offerVersion(f, offerId), caseVersion: caseVersion(f, 'w-one'),
  }), 'offer_state');

  // Reverse ordering: a reply accepted first becomes a real reservation, and
  // the extension then brings that confirmed appointment into the closure flow.
  const f2 = fixture(t);
  openCase(f2, 'w-two', {windows: WINDOW_WEEK});
  addAsset(f2, 'b2');
  addSlot(f2, 's2', '2026-10-06T09:00:00.000Z', '2026-10-06T09:30:00.000Z');
  f2.cmd('intake', 'joinWaitlist', {id: 'wl-2', caseId: 'w-two', caseVersion: caseVersion(f2, 'w-two'), windows: WINDOW_WEEK});
  const batch2 = f2.cmd('intake', 'backfillWaitlist', {deadlineAt: '2026-10-05T20:00:00.000Z'});
  const offer2 = batch2.offers[0].offerId as string;
  f2.setAt('2026-10-05T10:00:00.000Z');
  f2.cmd('intake', 'acceptBackfill', {
    offerId: offer2, offerVersion: offerVersion(f2, offer2), caseVersion: caseVersion(f2, 'w-two'),
  });
  f2.setAt(AT_DECLARE);
  f2.cmd('intake', 'declareClosure', {
    id: 'cl-2', startsAt: '2026-10-06T08:00:00.000Z', endsAt: '2026-10-06T12:00:00.000Z', reason: 'Closure over the slot',
  });
  const affected = f2.view().cases.get('w-two')!;
  assert.equal(affected.status, 'reserved');
  assert.equal(affected.closureId, 'cl-2');
  assert.equal(f2.view().slots.get('s2')?.closureId, 'cl-2');
  const desk = closureDesk(f2.view(), actor('intake'), AT_DECLARE);
  assert.ok(desk.contacts.some(row => row.caseId === 'w-two' && row.state === 'awaiting-contact'));
});

test('HTTP work entry exposes contacts, pending replies, free slots and settlement outcomes', async t => {
  const folder = mkdtempSync(join(tmpdir(), 'closure-http-'));
  const store = new JournalStore(join(folder, 'desk.json'));
  const people = [
    {id: 'intake', station: 'east', role: 'intake' as StaffRole, token: randomBytes(24).toString('hex')},
    {id: 'assessor', station: 'east', role: 'assessor' as StaffRole, token: randomBytes(24).toString('hex')},
    {id: 'stock', station: 'east', role: 'stock' as StaffRole, token: randomBytes(24).toString('hex')},
    {id: 'supervisor', station: 'east', role: 'supervisor' as StaffRole, token: randomBytes(24).toString('hex')},
  ];
  let now = SETUP;
  const server = stationServer(store, new StaffAccounts(people), () => now);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.close();
    server.closeIdleConnections();
    await once(server, 'close');
    store.close();
    rmSync(folder, {recursive: true, force: true});
  });
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  let counter = 0;
  const auth = (id: string) => 'Bearer ' + people.find(person => person.id === id)!.token;
  async function command(role: string, name: string, input: Record<string, unknown>, expected = 200) {
    const response = await fetch(base + '/commands/' + name, {
      method: 'POST',
      headers: {Authorization: auth(role), 'Content-Type': 'application/json'},
      body: JSON.stringify({requestId: 'h' + ++counter, ...input}),
    });
    const body = await response.json();
    assert.equal(response.status, expected, JSON.stringify(body));
    return body as any;
  }
  async function get(role: string, path: string) {
    const response = await fetch(base + path, {headers: {Authorization: auth(role)}});
    assert.equal(response.status, 200, path);
    return response.json() as Promise<any>;
  }

  await command('stock', 'registerAsset', {id: 'a1', serial: 'sa1', kind: 'walker', widthMm: 500, loadKg: 190, features: ['brake']});
  await command('stock', 'inspect', {assetId: 'a1', assetVersion: 1, passed: true, note: 'ok'});
  await command('assessor', 'addSlot', {id: 's-old', specialist: 'assessor', kinds: ['walker'], startsAt: '2026-10-05T09:00:00.000Z', endsAt: '2026-10-05T09:30:00.000Z'});
  await command('assessor', 'addSlot', {id: 's-new', specialist: 'assessor', kinds: ['walker'], startsAt: '2026-10-06T09:00:00.000Z', endsAt: '2026-10-06T09:30:00.000Z'});
  await command('intake', 'openCase', {
    id: 'c1', applicant: {reference: 'ref-c1', contactChannel: 'call-555', district: 'river'},
    requestedKind: 'walker', priority: 'urgent', targetAt: '2026-10-10T12:00:00.000Z',
    reachable: WINDOW_DAY6,
  });
  await command('assessor', 'assess', {caseId: 'c1', caseVersion: 1, profile: PROFILE, evidence: 'm'});
  await command('intake', 'reserve', {caseId: 'c1', caseVersion: 2, assetId: 'a1', assetVersion: 2, slotId: 's-old', slotVersion: 1});

  now = AT_DECLARE;
  const closure = await command('intake', 'declareClosure', {id: 'cl1', startsAt: CL_START, endsAt: CL_END, reason: 'test closure'});
  assert.equal(closure.affected[0].caseId, 'c1');
  const deskBefore = await get('intake', '/desk');
  assert.ok(deskBefore.contacts.some((row: any) => row.caseId === 'c1' && row.contactChannel === 'call-555'));
  assert.equal(deskBefore.closureCounts.affectedFamilies, 1);
  const closures = await get('intake', '/closures');
  assert.deepEqual(closures.items[0].affectedCaseIds, ['c1']);

  const caseVersionAtOffer = store.read().cases.get('c1')!.version;
  const offer = await command('intake', 'offerReschedule', {
    id: 'of1', caseId: 'c1', caseVersion: caseVersionAtOffer, slotId: 's-new', slotVersion: 1,
    deadlineAt: '2026-10-05T18:00:00.000Z',
  });
  assert.equal(offer.status, 'pending');
  const caseVersionAtAccept = store.read().cases.get('c1')!.version;
  const deskPending = await get('intake', '/desk');
  assert.equal(deskPending.pendingOffers.length, 1);
  assert.equal(deskPending.pendingOffers[0].id, 'of1');
  assert.equal(deskPending.reopenableSlots.some((row: any) => row.id === 's-new'), false);

  // Two concurrent accepts of the same offer: exactly one wins.
  now = '2026-10-05T10:00:00.000Z';
  const [first, second] = await Promise.all([
    command('intake', 'acceptOffer', {offerId: 'of1', offerVersion: 1, caseVersion: caseVersionAtAccept}),
    command('intake', 'acceptReschedule', {offerId: 'of1', offerVersion: 1, caseVersion: caseVersionAtAccept}, 409),
  ]);
  assert.equal(first.status, 'accepted');
  assert.ok(['offer_state', 'stale_version'].includes(second.error), JSON.stringify(second));
  assert.equal(store.read().cases.get('c1')?.settlement?.type, 'reschedule');

  const deskAfter = await get('intake', '/desk');
  assert.equal(deskAfter.closureCounts.rescheduled, 1);
  assert.equal(deskAfter.settlements[0].resolvedAs, 'reschedule');
  const caseView = await get('intake', '/cases/c1');
  assert.equal(caseView.status, 'reserved');
  assert.equal(caseView.settlement.type, 'reschedule');

  // The waitlist planning endpoint is a non-mutating preview.
  const plan = await get('intake', '/waitlist/plan?limit=10');
  assert.equal(plan.assignments.length, 0);
});
