import {createHash, randomUUID} from 'node:crypto';
import {closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync} from 'node:fs';
import {dirname} from 'node:path';
import type {Actor, Asset, Audit, CaseRecord, ChangeSet, ClosureRecord, OfferRecord, Result, Slot, WaitlistEntry} from './contracts.js';
import {DeskError, fail, present} from './contracts.js';

export interface View {
  readonly sequence: number;
  readonly cases: ReadonlyMap<string, CaseRecord>;
  readonly assets: ReadonlyMap<string, Asset>;
  readonly slots: ReadonlyMap<string, Slot>;
  readonly closures: ReadonlyMap<string, ClosureRecord>;
  readonly offers: ReadonlyMap<string, OfferRecord>;
  readonly waitlist: ReadonlyMap<string, WaitlistEntry>;
  readonly audits: readonly TraceEntry[];
}

export interface TraceEntry extends Audit {
  readonly sequence: number;
}

interface StoredResult {
  readonly fingerprint: string;
  readonly result: Result;
}

interface Commit extends ChangeSet {
  readonly sequence: number;
  readonly actor: Actor;
  readonly key: string;
  readonly fingerprint: string;
  readonly result: Result;
}

interface Journal {
  readonly schema: 1;
  readonly entries: readonly Commit[];
}

export interface Pending<TResult extends Result = Result> extends ChangeSet {
  readonly result: TResult;
}

function canonical(value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map(canonical).join(',') + ']';
  }
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    return '{' + Object.entries(value)
      .sort(([left], [right]) => left.localeCompare(right, 'en'))
      .map(([name, item]) => JSON.stringify(name) + ':' + canonical(item))
      .join(',') + '}';
  }
  return fail('invalid_payload', 'Command contains an unsupported value', 400);
}

function digest(value: unknown): string {
  return createHash('sha256').update(canonical(value)).digest('hex');
}

function receiptKey(actor: Actor, key: string): string {
  return JSON.stringify([actor.station, actor.id, key]);
}

function empty(): View {
  return {
    sequence: 0, cases: new Map(), assets: new Map(), slots: new Map(),
    closures: new Map(), offers: new Map(), waitlist: new Map(), audits: [],
  };
}

function advanced<T extends {id: string; version: number}>(
  target: Map<string, T>,
  value: T,
): void {
  const before = target.get(value.id);
  if (value.version !== (before?.version ?? 0) + 1) {
    throw new Error('Journal version does not follow previous record for ' + value.id);
  }
  target.set(value.id, value);
}

function validateLinks(view: View): void {
  for (const item of view.cases.values()) {
    const link = item.hold;
    if (!link) {
      if (['reserved', 'fitting', 'on-loan', 'returning'].includes(item.status)) {
        throw new Error('Case lost its allocation: ' + item.id);
      }
      continue;
    }
    const asset = present(view.assets.get(link.assetId), 'Linked asset');
    const slot = present(view.slots.get(link.slotId), 'Linked appointment');
    if (asset.station !== item.station || slot.station !== item.station) {
      throw new Error('Allocation crosses stations: ' + item.id);
    }
    if (item.status === 'closed') {
      continue;
    }
    if (!item.assessment || item.assessment.revision !== link.assessmentRevision) {
      throw new Error('Allocation lost assessment revision: ' + item.id);
    }
    if (asset.caseId !== item.id || slot.caseId !== item.id) {
      throw new Error('Allocation points to unrelated records: ' + item.id);
    }
    const assetByCase: Record<string, string> = {
      reserved: 'held', fitting: 'held', 'on-loan': 'on-loan', returning: 'inspection',
    };
    if (asset.status !== assetByCase[item.status]) {
      throw new Error('Asset and case disagree: ' + item.id);
    }
    if (slot.status !== (item.status === 'reserved' ? 'held' : 'used')) {
      throw new Error('Appointment and case disagree: ' + item.id);
    }
  }
  for (const asset of view.assets.values()) {
    if (asset.caseId) {
      const item = view.cases.get(asset.caseId);
      const offerLocked = [...view.offers.values()].some(offer =>
        offer.status === 'pending' && offer.assetId === asset.id && offer.caseId === asset.caseId);
      if (offerLocked) {
        if (asset.status !== 'held') {
          throw new Error('Offer-locked asset is not held: ' + asset.id);
        }
        continue;
      }
      if (item?.hold?.assetId !== asset.id || item.status === 'closed') {
        throw new Error('Asset points to an inactive case: ' + asset.id);
      }
    } else if (asset.status === 'held' || asset.status === 'on-loan') {
      throw new Error('Allocated asset has no case: ' + asset.id);
    }
  }
  for (const slot of view.slots.values()) {
    if (slot.status === 'held' && (!slot.caseId || view.cases.get(slot.caseId)?.hold?.slotId !== slot.id)) {
      throw new Error('Reserved appointment has no active allocation: ' + slot.id);
    }
    if (slot.status === 'offered') {
      const offer = slot.offerId ? view.offers.get(slot.offerId) : undefined;
      if (!offer || offer.status !== 'pending' || offer.slotId !== slot.id || slot.caseId !== offer.caseId) {
        throw new Error('Offered appointment has no active offer lock: ' + slot.id);
      }
    }
    if ((slot.status === 'available' || slot.status === 'cancelled') && slot.caseId) {
      throw new Error('Free appointment carries an allocation: ' + slot.id);
    }
  }
  for (const offer of view.offers.values()) {
    const item = view.cases.get(offer.caseId);
    const slot = view.slots.get(offer.slotId);
    const asset = view.assets.get(offer.assetId);
    if (!item || item.station !== offer.station || !slot || !asset) {
      throw new Error('Offer references a missing record: ' + offer.id);
    }
    if (offer.status === 'pending') {
      if (item.pendingOfferId !== offer.id) {
        throw new Error('Case does not point at its pending offer: ' + item.id);
      }
      if (slot.status !== 'offered' || slot.offerId !== offer.id) {
        throw new Error('Pending offer slot is not locked: ' + offer.id);
      }
    } else if (offer.status === 'accepted') {
      if (item.status !== 'reserved' || item.hold?.slotId !== offer.slotId || item.hold?.assetId !== offer.assetId) {
        throw new Error('Accepted offer did not become the case allocation: ' + offer.id);
      }
      if (slot.status !== 'held') {
        throw new Error('Accepted offer slot is not held: ' + offer.id);
      }
    } else if (slot.status === 'offered' && slot.offerId === offer.id) {
      throw new Error('Settled offer still locks its slot: ' + offer.id);
    }
    if (offer.waitlistId) {
      const entry = view.waitlist.get(offer.waitlistId);
      if (!entry || entry.caseId !== offer.caseId || entry.station !== offer.station) {
        throw new Error('Offer waitlist link is broken: ' + offer.id);
      }
      if (offer.status === 'pending' && entry.status !== 'offered') {
        throw new Error('Pending backfill offer has no offered waitlist entry: ' + offer.id);
      }
      if (offer.status === 'accepted' && entry.status !== 'fulfilled') {
        throw new Error('Accepted backfill offer did not fulfil the waitlist entry: ' + offer.id);
      }
    }
  }
  for (const entry of view.waitlist.values()) {
    const item = view.cases.get(entry.caseId);
    if (!item || item.station !== entry.station) {
      throw new Error('Waitlist entry references a missing case: ' + entry.id);
    }
    if (entry.status === 'offered') {
      const offer = entry.offerId ? view.offers.get(entry.offerId) : undefined;
      if (!offer || offer.status !== 'pending' || offer.kind !== 'backfill') {
        throw new Error('Waitlist entry is offered without a pending backfill offer: ' + entry.id);
      }
    }
  }
}

function apply(view: View, entry: Commit): View {
  if (entry.sequence !== view.sequence + 1 || !entry.audits.length) {
    throw new Error('Missing or out-of-order journal entry');
  }
  const cases = new Map(view.cases);
  const assets = new Map(view.assets);
  const slots = new Map(view.slots);
  const closures = new Map(view.closures);
  const offers = new Map(view.offers);
  const waitlist = new Map(view.waitlist);
  for (const change of entry.changes) {
    switch (change.kind) {
      case 'case':
        advanced(cases, change.value);
        break;
      case 'asset':
        advanced(assets, change.value);
        break;
      case 'slot':
        advanced(slots, change.value);
        break;
      case 'closure':
        advanced(closures, change.value);
        break;
      case 'offer':
        advanced(offers, change.value);
        break;
      case 'waitlist':
        advanced(waitlist, change.value);
        break;
      default:
        throw new Error('Unsupported journal record type');
    }
  }
  const audits = [...view.audits, ...entry.audits.map(audit => ({...audit, sequence: entry.sequence}))];
  const next: View = {sequence: entry.sequence, cases, assets, slots, closures, offers, waitlist, audits};
  validateLinks(next);
  return next;
}

export class JournalStore {
  private view: View = empty();
  private readonly receipts = new Map<string, StoredResult>();
  private entries: readonly Commit[] = [];
  private lock = '';
  private poisoned = false;

  constructor(readonly path: string) {
    mkdirSync(dirname(path), {recursive: true, mode: 0o700});
    this.claimProcessLock();
    try {
      this.restore();
    } catch (error) {
      this.close();
      throw error;
    }
  }

  private claimProcessLock(): void {
    const name = this.path + '.lock';
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const fd = openSync(name, 'wx', 0o600);
        try {
          writeFileSync(fd, String(process.pid));
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
        this.lock = name;
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw error;
        }
        const pid = Number(readFileSync(name, 'utf8'));
        if (!Number.isSafeInteger(pid) || pid < 2) {
          throw new Error('Clock or process lock initialization is incomplete');
        }
        try {
          process.kill(pid, 0);
        } catch (probe) {
          if ((probe as NodeJS.ErrnoException).code === 'ESRCH' && attempt === 0) {
            unlinkSync(name);
            continue;
          }
        }
        throw new Error('Another process owns the station journal');
      }
    }
    throw new Error('Could not claim the station journal');
  }

  private restore(): void {
    if (!existsSync(this.path)) {
      return;
    }
    const journal = JSON.parse(readFileSync(this.path, 'utf8')) as Journal;
    if (journal.schema !== 1 || !Array.isArray(journal.entries)) {
      throw new Error('Unsupported journal format');
    }
    for (const entry of journal.entries as readonly Commit[]) {
      const key = receiptKey(entry.actor, entry.key);
      if (this.receipts.has(key)) {
        throw new Error('Duplicate receipt in stored journal');
      }
      this.view = apply(this.view, entry);
      this.receipts.set(key, {fingerprint: entry.fingerprint, result: entry.result});
    }
    this.entries = journal.entries;
  }

  private persist(entries: readonly Commit[]): void {
    const temporary = this.path + '.' + randomUUID() + '.tmp';
    const journal: Journal = {schema: 1, entries};
    let renamed = false;
    try {
      const fd = openSync(temporary, 'wx', 0o600);
      try {
        writeFileSync(fd, JSON.stringify(journal) + '\n');
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(temporary, this.path);
      renamed = true;
      const directory = openSync(dirname(this.path), 'r');
      try {
        fsyncSync(directory);
      } finally {
        closeSync(directory);
      }
    } catch (error) {
      if (!renamed && existsSync(temporary)) {
        unlinkSync(temporary);
      }
      if (renamed) {
        this.poisoned = true;
      }
      throw error;
    }
  }

  private checkOpen(): void {
    if (!this.lock || this.poisoned) {
      throw new DeskError('storage_unavailable', 'Journal requires reopening', 503);
    }
  }

  read(): View {
    this.checkOpen();
    return this.view;
  }

  readAt(sequence: number): View {
    this.checkOpen();
    if (!Number.isSafeInteger(sequence) || sequence < 0 || sequence > this.view.sequence) {
      return fail('sequence_not_found', 'Journal sequence was not committed', 404);
    }
    if (sequence === this.view.sequence) {
      return this.view;
    }
    return this.entries.slice(0, sequence).reduce(apply, empty());
  }

  execute(actor: Actor, key: string, command: string, input: unknown, plan: (view: View) => Pending): Result {
    this.checkOpen();
    const id = receiptKey(actor, key);
    const fingerprint = digest([actor.role, command, input]);
    const previous = this.receipts.get(id);
    if (previous) {
      if (previous.fingerprint !== fingerprint) {
        return fail('request_reused', 'Request identifier belongs to a different command');
      }
      return previous.result;
    }
    const pending = plan(this.view);
    const entry: Commit = {...pending, sequence: this.view.sequence + 1, actor, key, fingerprint};
    const next = apply(this.view, entry);
    const entries = [...this.entries, entry];
    this.persist(entries);
    this.entries = entries;
    this.view = next;
    this.receipts.set(id, {fingerprint, result: pending.result});
    return pending.result;
  }

  close(): void {
    if (this.lock) {
      unlinkSync(this.lock);
      this.lock = '';
    }
  }
}

export function caseAt(view: View, id: string, actor: Actor): CaseRecord {
  return scoped(view.cases.get(id), actor, 'Case');
}

export function assetAt(view: View, id: string, actor: Actor): Asset {
  return scoped(view.assets.get(id), actor, 'Asset');
}

export function slotAt(view: View, id: string, actor: Actor): Slot {
  return scoped(view.slots.get(id), actor, 'Appointment');
}

function scoped<T extends {station: string}>(row: T | undefined, actor: Actor, label: string): T {
  if (!row || row.station !== actor.station) {
    return fail('not_found', label + ' was not found at this station', 404);
  }
  return row;
}
