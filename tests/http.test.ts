import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp, rm} from 'node:fs/promises';
import type {AddressInfo} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import type {TestContext} from 'node:test';
import {StaffAccounts, stationServer} from '../src/http.js';
import {JournalStore} from '../src/state.js';

const now = '2026-10-05T08:00:00.000Z';
const targetAt = '2026-10-05T12:00:00.000Z';
const startsAt = '2026-10-05T09:00:00.000Z';
const endsAt = '2026-10-05T09:30:00.000Z';
const profile = {kind: 'walker', minWidthMm: 400, maxWidthMm: 520, loadKg: 80, requiredFeatures: []};

async function api(t: TestContext) {
  const folder = await mkdtemp(join(tmpdir(), 'desk-http-'));
  const store = new JournalStore(join(folder, 'desk.json'));
  const people = [
    {id: 'intake', station: 'east', role: 'intake', token: randomBytes(24).toString('hex')},
    {id: 'assessor', station: 'east', role: 'assessor', token: randomBytes(24).toString('hex')},
    {id: 'stock', station: 'east', role: 'stock', token: randomBytes(24).toString('hex')},
    {id: 'west', station: 'west', role: 'intake', token: randomBytes(24).toString('hex')},
  ];
  const server = stationServer(store, new StaffAccounts(people), () => now);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.close();
    server.closeIdleConnections();
    await once(server, 'close');
    store.close();
    await rm(folder, {recursive: true, force: true});
  });
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  let counter = 0;
  function authorization(id: string): string {
    const account = people.find(row => row.id === id);
    assert(account);
    return 'Bearer ' + account.token;
  }
  function request(path: string, role?: string, init?: RequestInit) {
    const headers = new Headers(init?.headers);
    if (role) {
      headers.set('Authorization', authorization(role));
    }
    return fetch(base + path, {...init, headers});
  }
  function command(role: string, name: string, input: Record<string, unknown>) {
    return request('/commands/' + name, role, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({requestId: 'http-' + ++counter, ...input}),
    });
  }
  async function expectOk(role: string, name: string, input: Record<string, unknown>) {
    const response = await command(role, name, input);
    assert.equal(response.status, 200, await response.text());
  }
  async function requestFit(id: string) {
    await expectOk('intake', 'openCase', {
      id,
      applicant: {reference: 'subject-' + id, contactChannel: 'front desk', district: 'river'},
      requestedKind: 'walker',
      targetAt,
      priority: 'urgent',
    });
    await expectOk('assessor', 'assess', {caseId: id, caseVersion: 1, profile, evidence: 'Measured'});
  }
  return {request, command, expectOk, requestFit, view: () => store.read()};
}

test('HTTP commands check scopes before exposing private records or accepting writes', async t => {
  const d = await api(t);
  const health = await d.request('/health');
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), {status: 'ok'});
  const anonymous = await d.request('/desk');
  assert.equal(anonymous.status, 401);
  assert.equal((await anonymous.json() as {error: string}).error, 'unauthenticated');
  await d.requestFit('first');
  const outOfScope = await d.request('/cases/first', 'west');
  assert.equal(outOfScope.status, 404);
  const read = await d.request('/cases/first', 'assessor');
  const visible = await read.json() as {applicant: Record<string, unknown>};
  assert.equal(visible.applicant.reference, 'subject-first');
  assert.ok(!Object.hasOwn(visible.applicant, 'contactChannel'));
  assert.equal(read.headers.get('cache-control'), 'no-store');
  const blocked = await d.command('stock', 'cancelCase', {caseId: 'first', caseVersion: 2, reason: 'Mistake'});
  assert.equal(blocked.status, 403);
  assert.equal(d.view().sequence, 2);
});

test('two competing HTTP calls never reserve the same pair of resources', async t => {
  const d = await api(t);
  await d.requestFit('first');
  await d.requestFit('second');
  await d.expectOk('stock', 'registerAsset', {
    id: 'walker-1', serial: 'sample-1', kind: 'walker', widthMm: 500, loadKg: 100, features: [],
  });
  await d.expectOk('stock', 'inspect', {assetId: 'walker-1', assetVersion: 1, passed: true, note: 'Checked'});
  await d.expectOk('assessor', 'addSlot', {
    id: 'next', startsAt, endsAt, specialist: 'assessor', kinds: ['walker'],
  });
  const competing = {
    caseVersion: 2, assetId: 'walker-1', assetVersion: 2, slotId: 'next', slotVersion: 1,
  };
  const responses = await Promise.all([
    d.command('intake', 'reserve', {caseId: 'first', ...competing}),
    d.command('intake', 'reserve', {caseId: 'second', ...competing}),
  ]);
  assert.deepEqual(responses.map(response => response.status).sort(), [200, 409]);
  const current = d.view();
  const cases = [...current.cases.values()];
  const winner = cases.find(c => c.status === 'reserved');
  const waiting = cases.find(c => c.status === 'assessed');
  assert.notEqual(winner?.id, waiting?.id);
  assert.equal(waiting?.hold, undefined);
  assert.equal(current.assets.get('walker-1')?.caseId, winner?.id);
  assert.equal(current.slots.get('next')?.caseId, winner?.id);
});

test('malformed and oversized request bodies leave the journal untouched', async t => {
  const d = await api(t);
  const before = d.view().sequence;
  const common = {method: 'POST', headers: {'Content-Type': 'application/json'}};
  const broken = await d.request('/commands/openCase', 'intake', {...common, body: '{broken'});
  assert.equal(broken.status, 400);
  assert.equal((await broken.json() as {error: string}).error, 'invalid_json');
  const big = await d.request('/commands/openCase', 'intake', {...common, body: 'a'.repeat(65_537)});
  assert.equal(big.status, 413);
  assert.equal((await big.json() as {error: string}).error, 'body_limit');
  const untyped = await d.request('/commands/openCase', 'intake', {method: 'POST', body: '{}'});
  assert.equal(untyped.status, 415);
  assert.equal(d.view().sequence, before);
});
