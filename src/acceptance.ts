import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {once} from 'node:events';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {AddressInfo} from 'node:net';
import type {Server} from 'node:http';
import type {StaffRole} from './contracts.js';
import {JournalStore} from './state.js';
import {StaffAccounts, stationServer} from './http.js';

interface Verification {
  readonly name: string;
  readonly observed: string;
}

interface BasicResponse {
  readonly id?: string;
  readonly status?: string;
  readonly version?: number;
  readonly error?: string;
}

async function accept(): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), 'equipment-desk-'));
  const roles = ['intake', 'assessor', 'stock', 'dispatch', 'supervisor'] as const;
  const staff = roles.map(role => ({id: role, role, station: 'east', token: randomBytes(24).toString('hex')}));
  const checks: Verification[] = [];
  let now = '2026-10-05T08:00:00.000Z';
  const journal = join(directory, 'station.json');
  const accounts = new StaffAccounts(staff);
  let store = new JournalStore(journal);
  let server: Server | undefined;
  let base = '';
  let requestId = 0;
  async function listen(): Promise<Server> {
    const next = stationServer(store, accounts, () => now);
    next.listen(0, '127.0.0.1');
    await once(next, 'listening');
    const address = next.address() as AddressInfo;
    base = 'http://127.0.0.1:' + address.port;
    return next;
  }
  async function close(): Promise<void> {
    if (server) {
      server.close();
      server.closeIdleConnections();
      await once(server, 'close');
      server = undefined;
    }
    store.close();
  }
  function credentials(role: StaffRole) {
    const account = staff.find(value => value.role === role);
    assert(account);
    return {Authorization: 'Bearer ' + account.token};
  }
  async function command(
    role: StaffRole,
    name: string,
    data: Record<string, unknown>,
    expectedStatus = 200,
  ): Promise<any> {
    const response = await fetch(base + '/commands/' + name, {
      method: 'POST',
      headers: {...credentials(role), 'Content-Type': 'application/json'},
      body: JSON.stringify({requestId: 'receipt-' + ++requestId, ...data}),
    });
    const value = await response.json() as BasicResponse;
    assert.equal(response.status, expectedStatus, JSON.stringify(value));
    return value;
  }
  async function get<T>(role: StaffRole, path: string): Promise<T> {
    const response = await fetch(base + path, {headers: credentials(role)});
    assert.equal(response.status, 200, path);
    return await response.json() as T;
  }
  try {
    server = await listen();
    await command('stock', 'registerAsset', {
      id: 'chair-19', serial: 'sample-19', kind: 'wheelchair', widthMm: 520,
      loadKg: 200, features: ['foldable'],
    });
    assert.equal((await command('stock', 'inspect', {
      assetId: 'chair-19', assetVersion: 1, passed: true, note: 'Brakes and latches checked',
    })).status, 'available');
    await command('assessor', 'addSlot', {
      id: 'slot-11', specialist: 'assessor', kinds: ['wheelchair'],
      startsAt: '2026-10-05T09:00:00.000Z', endsAt: '2026-10-05T09:30:00.000Z',
    });
    const opened = {
      requestId: 'first-open', id: 'sample-case',
      applicant: {reference: 'local-22', contactChannel: 'station desk', district: 'east-village'},
      requestedKind: 'wheelchair', priority: 'urgent', targetAt: '2026-10-05T12:00:00.000Z',
    };
    const receipt = await command('intake', 'openCase', opened);
    await command('assessor', 'assess', {
      caseId: 'sample-case', caseVersion: 1, evidence: 'Measured fit at the desk',
      profile: {kind: 'wheelchair', minWidthMm: 480, maxWidthMm: 530, loadKg: 100, requiredFeatures: ['foldable']},
    });
    const plans = await get<{candidates: {assetId: string; slotId: string}[]}>('intake', '/cases/sample-case/plans');
    assert.deepEqual(plans.candidates.map(({assetId, slotId}) => [assetId, slotId]), [['chair-19', 'slot-11']]);
    await command('intake', 'reserve', {
      caseId: 'sample-case', caseVersion: 2, assetId: 'chair-19', assetVersion: 2,
      slotId: 'slot-11', slotVersion: 1,
    });
    const stock = await get<{items: {status: string; caseId: string}[]}>('stock', '/stock');
    assert.equal(stock.items[0]?.status, 'held');
    assert.equal(stock.items[0]?.caseId, 'sample-case');
    checks.push({name: 'allocation', observed: 'Matching assessment, cleared stock and an eligible slot were reserved together'});
    now = '2026-10-05T09:04:00.000Z';
    await command('assessor', 'fit', {
      caseId: 'sample-case', caseVersion: 3, satisfactory: true, evidence: 'Fitting accepted',
    });
    assert.equal((await command('dispatch', 'handover', {
      caseId: 'sample-case', caseVersion: 4, serial: 'sample-typo',
      dueAt: '2026-10-20T00:00:00.000Z', receipt: 'delivery-41',
    }, 409)).error, 'handover_mismatch');
    await command('dispatch', 'handover', {
      caseId: 'sample-case', caseVersion: 4, serial: 'sample-19',
      dueAt: '2026-10-20T00:00:00.000Z', receipt: 'delivery-41',
    });
    now = '2026-10-06T09:03:00.000Z';
    await command('supervisor', 'withdrawAsset', {
      assetId: 'chair-19', assetVersion: 4, notice: 'notice-gear', reason: 'Check attachment straps',
    });
    await command('dispatch', 'acceptReturn', {
      caseId: 'sample-case', caseVersion: 5, serial: 'sample-19', receipt: 'return-41', condition: 'unknown',
    });
    await command('stock', 'clearReturn', {
      caseId: 'sample-case', caseVersion: 6, passed: true, note: 'Loan returned to station',
    });
    const returns = await get<{items: {status: string}[]}>('stock', '/stock');
    assert.equal(returns.items[0]?.status, 'maintenance');
    checks.push({name: 'return', observed: 'Returned stock stayed out of circulation while a withdrawal notice was open'});
    await close();
    store = new JournalStore(journal);
    server = await listen();
    assert.deepEqual(await command('intake', 'openCase', opened), receipt);
    const item = await get<{status: string}>('dispatch', '/cases/sample-case');
    assert.equal(item.status, 'closed');
    const history = await get<{items: {action: string}[]}>('supervisor', '/cases/sample-case/history');
    assert.equal(history.items.filter(row => row.action === 'case-opened').length, 1);
    checks.push({name: 'restart', observed: 'Closed case, recall and the original command receipt survived reopening'});

    // ---- 第 004 题：临时闭站、受影响家庭改约与剩余名额递补 ----
    now = '2026-10-07T08:00:00.000Z';
    await command('stock', 'registerAsset', {
      id: 'walk-1', serial: 'walk-serial-1', kind: 'walker', widthMm: 480, loadKg: 120, features: ['brake'],
    });
    await command('stock', 'inspect', {assetId: 'walk-1', assetVersion: 1, passed: true, note: 'Walker checked'});
    await command('stock', 'registerAsset', {
      id: 'walk-2', serial: 'walk-serial-2', kind: 'walker', widthMm: 490, loadKg: 120, features: ['brake'],
    });
    await command('stock', 'inspect', {assetId: 'walk-2', assetVersion: 1, passed: true, note: 'Second walker checked'});
    await command('assessor', 'addSlot', {
      id: 'close-old', specialist: 'assessor', kinds: ['walker'],
      startsAt: '2026-10-07T09:00:00.000Z', endsAt: '2026-10-07T09:30:00.000Z',
    });
    await command('assessor', 'addSlot', {
      id: 'close-new', specialist: 'assessor', kinds: ['walker'],
      startsAt: '2026-10-08T09:00:00.000Z', endsAt: '2026-10-08T09:30:00.000Z',
    });
    await command('assessor', 'addSlot', {
      id: 'backfill-slot', specialist: 'assessor', kinds: ['walker'],
      startsAt: '2026-10-09T09:00:00.000Z', endsAt: '2026-10-09T09:30:00.000Z',
    });
    await command('intake', 'openCase', {
      id: 'close-family',
      applicant: {reference: 'close-ref-1', contactChannel: 'phone-31', district: 'east-village'},
      requestedKind: 'walker', priority: 'urgent', targetAt: '2026-10-09T18:00:00.000Z',
      reachable: [{startsAt: '2026-10-08T00:00:00.000Z', endsAt: '2026-10-08T23:59:59.999Z'}],
    });
    await command('assessor', 'assess', {
      caseId: 'close-family', caseVersion: 1, evidence: 'Walker fit profile',
      profile: {kind: 'walker', minWidthMm: 450, maxWidthMm: 520, loadKg: 100, requiredFeatures: ['brake']},
    });
    await command('intake', 'reserve', {
      caseId: 'close-family', caseVersion: 2, assetId: 'walk-1', assetVersion: 2,
      slotId: 'close-old', slotVersion: 1,
    });
    await command('intake', 'openCase', {
      id: 'wait-family',
      applicant: {reference: 'wait-ref-1', contactChannel: 'phone-32', district: 'east-village'},
      requestedKind: 'walker', priority: 'routine', targetAt: '2026-10-09T18:00:00.000Z',
    });
    await command('assessor', 'assess', {
      caseId: 'wait-family', caseVersion: 1, evidence: 'Waitlist profile',
      profile: {kind: 'walker', minWidthMm: 450, maxWidthMm: 520, loadKg: 100, requiredFeatures: ['brake']},
    });
    await command('intake', 'joinWaitlist', {
      id: 'wl-close', caseId: 'wait-family', caseVersion: 2,
      windows: [{startsAt: '2026-10-09T00:00:00.000Z', endsAt: '2026-10-09T23:59:59.999Z'}],
    });

    const closure = await command('intake', 'declareClosure', {
      id: 'close-1', startsAt: '2026-10-07T08:30:00.000Z', endsAt: '2026-10-07T12:00:00.000Z',
      reason: 'Temporary station closure',
    });
    assert.equal(closure.affected[0].caseId, 'close-family');

    await command('intake', 'offerReschedule', {
      id: 'resched-1', caseId: 'close-family', caseVersion: closure.affected[0].caseVersion,
      slotId: 'close-new', slotVersion: 1, deadlineAt: '2026-10-07T18:00:00.000Z',
    });
    now = '2026-10-07T08:20:00.000Z';
    const familyCard = await get<{version: number}>('intake', '/cases/close-family');
    const rescheduled = await command('intake', 'acceptReschedule', {
      offerId: 'resched-1', offerVersion: 1, caseVersion: familyCard.version,
    });
    assert.equal(rescheduled.resolution, 'rescheduled');

    const batch = await command('intake', 'backfillWaitlist', {
      id: 'bf-close', deadlineAt: '2026-10-07T20:00:00.000Z',
    });
    assert.equal(batch.offers.length, 1);
    assert.equal(batch.offers[0].waitlistId, 'wl-close');
    assert.equal(batch.offers[0].slotId, 'backfill-slot');
    now = '2026-10-07T08:25:00.000Z';
    const waitCard = await get<{version: number}>('intake', '/cases/wait-family');
    const backfilled = await command('intake', 'acceptBackfill', {
      offerId: batch.offers[0].offerId, offerVersion: 1, caseVersion: waitCard.version,
    });
    assert.equal(backfilled.resolution, 'backfilled');

    const desk = await get<{
      closureCounts: {rescheduled: number; backfilled: number};
      contacts: {caseId: string; state: string}[];
    }>('intake', '/desk');
    assert.equal(desk.closureCounts.rescheduled, 1);
    assert.equal(desk.closureCounts.backfilled, 1);
    assert.ok(desk.contacts.some(row => row.caseId === 'close-family' && row.state === 'rescheduled'));
    const closureList = await get<{items: {id: string}[]}>('intake', '/closures');
    assert.equal(closureList.items[0]?.id, 'close-1');
    checks.push({
      name: 'closure-reschedule-backfill',
      observed: 'Closure impact kept the original equipment and order; a deadline-locked reachable backup was accepted as 改约; the freed remaining slot was matched to the registered waitlist household and accepted as 递补',
    });

    process.stdout.write(JSON.stringify({checks}, null, 2) + '\n');
  } finally {
    await close();
    await rm(directory, {recursive: true, force: true});
  }
}

try {
  await accept();
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
