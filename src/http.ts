import {createHash, timingSafeEqual} from 'node:crypto';
import {createServer} from 'node:http';
import type {IncomingMessage, Server, ServerResponse} from 'node:http';
import {DeskError, fail, instant, key, object, staffRoles, choice, text} from './contracts.js';
import type {Actor} from './contracts.js';
import {candidatePlans, caseDetail, caseHistory, stationCalendar, stationInventory, workQueue} from './planning.js';
import {execute} from './station.js';
import type {JournalStore} from './state.js';
import {allocationWorklist, assetHistory, exceptionDesk, stationActivity} from './reporting.js';
import {inventoryCapacity, previewSchedule} from './schedule.js';
import {custodyDesk, receiptLookup} from './custody.js';
import {
  backfillPreview, closureDesk, closureDetail, listClosures, listOffers, listWaitlist,
} from './closure.js';

interface StaffEntry {
  readonly hash: Buffer;
  readonly actor: Actor;
}

const bodyLimit = 64 * 1024;
const fixedOrigin = 'http://localhost';
const unauthenticated = () => fail('unauthenticated', 'Staff credentials are required', 401);

function tokenHash(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest();
}

export class StaffAccounts {
  private readonly entries: readonly StaffEntry[];

  constructor(config: unknown) {
    if (!Array.isArray(config) || config.length < 1 || config.length > 500) {
      fail('invalid_accounts', 'Provide a nonempty list of staff accounts', 400);
    }
    const tokens = new Set<string>();
    const identifiers = new Set<string>();
    this.entries = config.map(value => {
      const row = object(value);
      const token = text(row, 'token', 128);
      if (!/^[A-Za-z0-9_-]{24,128}$/.test(token) || tokens.has(token)) {
        return fail('invalid_accounts', 'Staff credentials must be unique and at least 24 characters', 400);
      }
      const actor = {id: key(row, 'id'), role: choice(row, 'role', staffRoles), station: key(row, 'station')};
      const identity = JSON.stringify([actor.station, actor.id]);
      if (identifiers.has(identity)) {
        return fail('invalid_accounts', 'Staff identifier must be unique within each station', 400);
      }
      tokens.add(token);
      identifiers.add(identity);
      return {hash: tokenHash(token), actor};
    });
  }

  authenticate(header: string | undefined): Actor {
    const match = /^Bearer ([A-Za-z0-9_-]{24,128})$/.exec(header ?? '');
    if (!match?.[1]) {
      return unauthenticated();
    }
    const given = tokenHash(match[1]);
    let found: Actor | undefined;
    for (const entry of this.entries) {
      if (timingSafeEqual(entry.hash, given)) {
        found = entry.actor;
      }
    }
    return found ?? unauthenticated();
  }
}

function write(response: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value) + '\n';
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  response.end(body);
}

function unpack(uri: string | undefined): URL {
  if (!uri || uri.length > 4096 || !uri.startsWith('/') || uri.startsWith('//')) {
    return fail('invalid_url', 'Request path is invalid', 400);
  }
  try {
    return new URL(uri, fixedOrigin);
  } catch {
    return fail('invalid_url', 'Request path is invalid', 400);
  }
}

function requestBody(request: IncomingMessage): Promise<unknown> {
  const contentType = request.headers['content-type']?.split(';', 1)[0]?.trim();
  if (contentType !== 'application/json') {
    return Promise.reject(new DeskError('invalid_media_type', 'Send JSON data', 415));
  }
  const declared = request.headers['content-length'];
  if (declared && (!/^\d+$/.test(declared) || Number(declared) > bodyLimit)) {
    return Promise.reject(new DeskError('body_limit', 'Request is too large', 413));
  }
  return new Promise((resolve, reject) => {
    const parts: Buffer[] = [];
    let size = 0;
    let over = false;
    request.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > bodyLimit) {
        over = true;
        parts.length = 0;
      } else if (!over) {
        parts.push(chunk);
      }
    });
    request.once('error', reject);
    request.once('end', () => {
      if (over) {
        reject(new DeskError('body_limit', 'Request is too large', 413));
        return;
      }
      try {
        const raw = new TextDecoder('utf-8', {fatal: true}).decode(Buffer.concat(parts));
        resolve(JSON.parse(raw));
      } catch {
        reject(new DeskError('invalid_json', 'Request is not valid UTF-8 JSON', 400));
      }
    });
  });
}

function singleParameter(url: URL, field: string): string | undefined {
  const values = url.searchParams.getAll(field);
  if (values.length > 1) {
    return fail('duplicate_parameter', 'Repeat parameter: ' + field, 400);
  }
  return values[0];
}

function getRoute(store: JournalStore, actor: Actor, url: URL, now: string): unknown {
  const view = store.read();
  if (url.pathname === '/desk') {
    const items = workQueue(view, actor, now);
    if (actor.role === 'intake' || actor.role === 'supervisor') {
      const closure = closureDesk(view, actor, now);
      return {
        station: actor.station, asOf: now, sequence: view.sequence, items,
        closure,
        closures: closure.closures,
        contacts: closure.contacts,
        offers: closure.offers,
        pendingOffers: closure.pendingOffers,
        dueOffers: closure.dueOffers,
        waitlist: closure.waitlist,
        reopenableSlots: closure.reopenableSlots,
        settlements: closure.settlements,
        closureCounts: closure.counts,
      };
    }
    return {station: actor.station, asOf: now, sequence: view.sequence, items};
  }
  if (url.pathname === '/closures' || url.pathname === '/closure') {
    return listClosures(view, actor);
  }
  if (url.pathname === '/closures/desk' || url.pathname === '/closure/desk' ||
    url.pathname === '/closure-desk' || url.pathname === '/reschedule-desk' ||
    url.pathname === '/reschedule' || url.pathname === '/backfill-desk') {
    return closureDesk(view, actor, now);
  }
  const closureTarget = /^\/closures\/([^/]+)$/.exec(url.pathname)?.[1] ??
    /^\/closure\/([^/]+)$/.exec(url.pathname)?.[1];
  if (closureTarget) {
    const id = key({id: closureTarget}, 'id');
    return closureDetail(view, actor, id);
  }
  if (url.pathname === '/offers' || url.pathname === '/reschedule-offers') {
    const status = singleParameter(url, 'status') ?? undefined;
    const kind = singleParameter(url, 'kind') ?? undefined;
    return listOffers(view, actor, status, kind);
  }
  const offerTarget = /^\/offers\/([^/]+)$/.exec(url.pathname)?.[1];
  if (offerTarget) {
    const id = key({id: offerTarget}, 'id');
    const offer = view.offers.get(id);
    if (!offer || offer.station !== actor.station) {
      return fail('not_found', 'Offer was not found at this station', 404);
    }
    return {sequence: view.sequence, offer};
  }
  if (url.pathname === '/waitlist' || url.pathname === '/waiting-list') {
    return listWaitlist(view, actor, now);
  }
  if (url.pathname === '/waitlist/plan' || url.pathname === '/waitlist/preview' ||
    url.pathname === '/backfill/preview' || url.pathname === '/backfill/plan') {
    const limit = Number(singleParameter(url, 'limit') ?? '20');
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      return fail('invalid_limit', 'Match limit must be between 1 and 100', 400);
    }
    return backfillPreview(view, actor, now, limit);
  }
  if (url.pathname === '/backfill') {
    const limit = Number(singleParameter(url, 'limit') ?? '20');
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      return fail('invalid_limit', 'Match limit must be between 1 and 100', 400);
    }
    return backfillPreview(view, actor, now, limit);
  }
  if (url.pathname === '/stock') {
    return {station: actor.station, sequence: view.sequence, items: stationInventory(view, actor)};
  }
  if (url.pathname === '/stock/capacity') {
    return inventoryCapacity(view, actor);
  }
  if (url.pathname === '/schedule/preview') {
    const limit = singleParameter(url, 'limit') ?? '30';
    if (!/^[1-9]\d{0,2}$/.test(limit)) {
      return fail('invalid_limit', 'Schedule limit must be between 1 and 100', 400);
    }
    return previewSchedule(view, actor, now, Number(limit));
  }
  if (url.pathname === '/calendar') {
    const from = instant({from: singleParameter(url, 'from')}, 'from');
    const until = instant({until: singleParameter(url, 'until')}, 'until');
    return {sequence: view.sequence, from, until, items: stationCalendar(view, actor, from, until)};
  }
  if (url.pathname === '/exceptions') {
    return exceptionDesk(view, actor, now);
  }
  if (url.pathname === '/custody') {
    return custodyDesk(view, actor, now);
  }
  const receipt = /^\/custody\/receipts\/([^/]+)$/.exec(url.pathname)?.[1];
  if (receipt) {
    const id = key({id: receipt}, 'id');
    return receiptLookup(view, actor, id);
  }
  if (url.pathname === '/reports/activity') {
    const from = instant({from: singleParameter(url, 'from')}, 'from');
    const until = instant({until: singleParameter(url, 'until')}, 'until');
    return stationActivity(view, actor, {from, until}, sequence => store.readAt(sequence));
  }
  if (url.pathname === '/reports/allocations') {
    return {contentType: 'text/csv', text: allocationWorklist(view, actor, now)};
  }
  const asset = /^\/stock\/([^/]+)\/history$/.exec(url.pathname);
  if (asset?.[1]) {
    const id = key({id: asset[1]}, 'id');
    return {sequence: view.sequence, assetId: id, items: assetHistory(view, actor, id)};
  }
  const target = /^\/cases\/([^/]+)(?:\/(plans|history))?$/.exec(url.pathname);
  if (!target?.[1]) {
    return fail('not_found', 'Unknown endpoint', 404);
  }
  const id = key({id: target[1]}, 'id');
  if (target[2] === 'plans') {
    const limit = singleParameter(url, 'limit') ?? '12';
    if (!/^[1-9]\d{0,2}$/.test(limit)) {
      return fail('invalid_limit', 'Plan limit must be between 1 and 100', 400);
    }
    return candidatePlans(view, actor, id, now, Number(limit));
  }
  if (target[2] === 'history') {
    return {caseId: id, sequence: view.sequence, items: caseHistory(view, actor, id)};
  }
  return caseDetail(view, actor, id, now);
}

async function handle(
  store: JournalStore,
  accounts: StaffAccounts,
  clock: () => string,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  try {
    const url = unpack(request.url);
    const method = request.method;
    if (method === 'GET' && url.pathname === '/health') {
      write(response, 200, {status: 'ok'});
      return;
    }
    const actor = accounts.authenticate(request.headers.authorization);
    if (method === 'GET') {
      write(response, 200, getRoute(store, actor, url, clock()));
      return;
    }
    if (method === 'POST') {
      const action = /^\/commands\/([A-Za-z]+)$/.exec(url.pathname);
      if (!action?.[1]) {
        fail('not_found', 'Unknown command endpoint', 404);
      }
      const input = await requestBody(request);
      write(response, 200, execute(store, actor, clock(), action[1], input));
      return;
    }
    fail('method_not_allowed', 'Use an available read or command endpoint', 405);
  } catch (error) {
    request.resume();
    if (response.headersSent || response.destroyed) {
      return;
    }
    if (error instanceof DeskError) {
      write(response, error.status, {error: error.code, message: error.message});
    } else {
      write(response, 500, {error: 'internal', message: 'The station could not process the request'});
    }
  }
}

export function stationServer(store: JournalStore, accounts: StaffAccounts, clock = () => new Date().toISOString()): Server {
  const server = createServer({
    requestTimeout: 30_000,
    keepAliveTimeout: 5_000,
    maxHeaderSize: 8192,
  }, (request, response) => {
    void handle(store, accounts, clock, request, response);
  });
  server.headersTimeout = 10_000;
  return server;
}
