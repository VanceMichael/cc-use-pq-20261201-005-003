import type {
  Actor,
  Audit,
  Change,
  ClosureRecord,
  CommandContext,
  CaseRecord,
  JsonObject,
  OfferRecord,
  OfferStatus,
  ReachWindow,
  Result,
  Slot,
  WaitlistEntry,
} from './contracts.js';
import {
  addMinutes,
  assertFuture,
  assertRole,
  fail,
  instant,
  integer,
  key,
  object,
  present,
  text,
} from './contracts.js';
import {assetAt, caseAt, slotAt} from './state.js';
import type {Pending, View} from './state.js';
import {mismatch} from './fit.js';

const MAX_SPAN_MINUTES = 31 * 24 * 60;
const ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;

export interface RichResult extends Result {
  readonly [extra: string]: unknown;
}

type CommandPending = Pending<RichResult>;

function audit(cx: CommandContext, action: string, metadata: Audit['metadata']): Audit {
  return {action, actor: cx.actor.id, station: cx.actor.station, at: cx.now, metadata};
}

function respond(result: RichResult, changes: readonly Change[], audits: readonly Audit[]): CommandPending {
  return {result, changes: [...changes], audits: [...audits]};
}

function assertNewId<T extends {id: string}>(map: ReadonlyMap<string, T>, id: string, label: string): void {
  if (map.has(id)) {
    fail('duplicate_id', label + ' identifier already exists');
  }
}

function expectVersion(row: JsonObject, field: string, current: {version: number}): void {
  const expected = integer(row, field, 1, Number.MAX_SAFE_INTEGER);
  if (expected !== current.version) {
    fail('stale_version', 'Read the latest record version before retrying');
  }
}

function optionalText(row: JsonObject, field: string, max = 500): string | undefined {
  const value = row[field];
  if (value === undefined) {
    return undefined;
  }
  return text(row, field, max);
}

export function overlaps(startA: string, endA: string, startB: string, endB: string): boolean {
  return startA < endB && startB < endA;
}

export function parseWindows(input: unknown): ReachWindow[] {
  if (input === undefined || input === null) {
    return [];
  }
  if (!Array.isArray(input) || input.length > 10) {
    return fail('invalid_field', 'Reachable windows must be a list of at most 10 intervals', 400);
  }
  const seen = new Set<string>();
  return input.map(raw => {
    const window = object(raw);
    const startsAt = instant(window, 'startsAt');
    const endsAt = instant(window, 'endsAt');
    if (endsAt <= startsAt) {
      return fail('invalid_time', 'Reachable window must end after it starts', 422);
    }
    const signature = startsAt + '|' + endsAt;
    if (seen.has(signature)) {
      return fail('invalid_field', 'Repeated reachable window', 400);
    }
    seen.add(signature);
    return {startsAt, endsAt};
  });
}

function windowsFromRow(row: JsonObject): ReachWindow[] | undefined {
  const raw = row.windows ?? row.reachable ?? row.reachableWindows ?? row.availability;
  if (raw === undefined) {
    return undefined;
  }
  return parseWindows(raw);
}

function parseDeadline(row: JsonObject, now: string, defaultMinutes: number): string {
  if (typeof row.deadlineAt === 'string') {
    const deadlineAt = instant(row, 'deadlineAt');
    assertFuture(deadlineAt, now, 'Offer deadline');
    return deadlineAt;
  }
  const minutes = row.deadlineMinutes === undefined
    ? defaultMinutes
    : integer(row, 'deadlineMinutes', 1, 10_080);
  return addMinutes(now, minutes);
}

export function closuresAtStation(view: View, station: string): ClosureRecord[] {
  return [...view.closures.values()]
    .filter(closure => closure.station === station)
    .sort((a, b) => a.startsAt.localeCompare(b.startsAt) || a.id.localeCompare(b.id));
}

export function closureCovering(
  view: View,
  station: string,
  startsAt: string,
  endsAt: string,
): ClosureRecord | undefined {
  return closuresAtStation(view, station).find(closure =>
    overlaps(closure.startsAt, closure.endsAt, startsAt, endsAt));
}

export function slotInClosure(view: View, slot: Slot): ClosureRecord | undefined {
  return closureCovering(view, slot.station, slot.startsAt, slot.endsAt);
}

export function slotReachable(slot: Slot, windows: readonly ReachWindow[]): boolean {
  if (windows.length === 0) {
    return true;
  }
  return windows.some(window =>
    window.startsAt <= slot.startsAt && slot.endsAt <= window.endsAt);
}

function slotCompare(a: Slot, b: Slot): number {
  return a.startsAt.localeCompare(b.startsAt) || a.endsAt.localeCompare(b.endsAt) || a.id.localeCompare(b.id);
}

function assetFitCompare(assessment: NonNullable<CaseRecord['assessment']>) {
  return (a: {widthMm: number; loadKg: number; features: readonly string[]; availableSince?: string; id: string},
    b: typeof a): number => {
    const expense = (asset: typeof a) =>
      asset.widthMm - assessment.minWidthMm + (asset.loadKg - assessment.loadKg) * 4 + asset.features.length;
    return expense(a) - expense(b) ||
      (a.availableSince ?? '').localeCompare(b.availableSince ?? '') ||
      a.id.localeCompare(b.id);
  };
}

function originalOrder(view: View, caseId: string, openedAt: string): number {
  let rank = 0;
  for (const event of view.audits) {
    if (event.metadata.caseId === caseId &&
      (event.action === 'allocation-reserved' || event.action === 'offer-accepted')) {
      rank = Math.max(rank, event.sequence);
    }
  }
  return rank || Math.floor(Date.parse(openedAt) / 1000);
}

/* ------------------------------------------------------------------ */
/* Closure declaration and extension                                   */
/* ------------------------------------------------------------------ */

export interface AffectedFamily {
  readonly caseId: string;
  readonly caseVersion: number;
  readonly assetId: string;
  readonly slotId: string;
  readonly slotVersion: number;
  readonly closureId: string;
  readonly orderSeq: number;
  readonly reference: string;
  readonly contactChannel: string;
}

interface ImpactReport {
  readonly affected: AffectedFamily[];
  readonly voidedOffers: string[];
}

/**
 * Applies a closure interval to the current view, appending every change and
 * audit to the command's working lists. Pending offers whose proposed slot is
 * swallowed by the closure are voided; unstarted reservations inside it are
 * marked while keeping the case's hold, equipment and order.
 */
function applyClosureImpact(
  view: View,
  cx: CommandContext,
  closure: ClosureRecord,
  changes: Change[],
  audits: Audit[],
): ImpactReport {
  const affected: AffectedFamily[] = [];
  const voidedOffers: string[] = [];
  const touchedCases = new Set<string>();

  for (const offer of [...view.offers.values()]) {
    if (offer.station !== closure.station || offer.status !== 'pending') {
      continue;
    }
    const slot = view.slots.get(offer.slotId);
    if (!slot || !overlaps(slot.startsAt, slot.endsAt, closure.startsAt, closure.endsAt)) {
      continue;
    }
    const effects = terminateOffer(view, cx, offer, 'voided', 'closure:' + closure.id, {
      slotCancelled: true,
    });
    changes.push(...effects.changes);
    audits.push(...effects.audits);
    voidedOffers.push(offer.id);
    touchedCases.add(offer.caseId);
  }

  for (const item of [...view.cases.values()]) {
    if (item.station !== closure.station || item.status !== 'reserved' || !item.hold) {
      continue;
    }
    if (touchedCases.has(item.id)) {
      continue;
    }
    const slot = view.slots.get(item.hold.slotId);
    const asset = view.assets.get(item.hold.assetId);
    if (!slot || !asset) {
      continue;
    }
    if (!overlaps(slot.startsAt, slot.endsAt, closure.startsAt, closure.endsAt)) {
      continue;
    }
    // Extension re-scans the same closure: already marked records are untouched.
    if (item.closureId === closure.id && slot.closureId === closure.id) {
      continue;
    }
    const orderSeq = item.orderSeq ?? originalOrder(view, item.id, item.openedAt);
    const nextCase: CaseRecord = {...item, version: item.version + 1, closureId: closure.id, orderSeq};
    const nextSlot: Slot = {...slot, version: slot.version + 1, closureId: closure.id};
    changes.push({kind: 'case', value: nextCase});
    changes.push({kind: 'slot', value: nextSlot});
    audits.push(audit(cx, 'closure-impact', {
      caseId: item.id, assetId: asset.id, slotId: slot.id, closureId: closure.id, reason: closure.id,
    }));
    affected.push({
      caseId: item.id, caseVersion: nextCase.version, assetId: asset.id, slotId: slot.id,
      slotVersion: nextSlot.version, closureId: closure.id, orderSeq,
      reference: item.applicant.reference, contactChannel: item.applicant.contactChannel,
    });
  }

  return {affected, voidedOffers};
}

function validateInterval(startsAt: string, endsAt: string, now: string): void {
  if (endsAt <= startsAt) {
    fail('invalid_time', 'Closure end must be after its start', 422);
  }
  const minutes = (Date.parse(endsAt) - Date.parse(startsAt)) / 60_000;
  if (!Number.isFinite(minutes) || minutes <= 0 || minutes > MAX_SPAN_MINUTES) {
    fail('invalid_time', 'Closure interval must be between one minute and 31 days', 422);
  }
  if (endsAt <= now) {
    fail('invalid_time', 'Closure must still extend into the future', 422);
  }
}

export function declareClosure(view: View, cx: CommandContext, row: JsonObject): CommandPending {
  assertRole(cx.actor, 'intake', 'supervisor');
  const id = key(row, 'id');
  assertNewId(view.closures, id, 'Closure');
  const startsAt = instant(row, 'startsAt');
  const endsAt = instant(row, 'endsAt');
  validateInterval(startsAt, endsAt, cx.now);
  const reason = text(row, 'reason', 500);
  const station = cx.actor.station;
  const overlap = closuresAtStation(view, station).some(closure =>
    overlaps(closure.startsAt, closure.endsAt, startsAt, endsAt));
  if (overlap) {
    fail('closure_overlap', 'Another closure interval already covers part of this range');
  }
  const closure: ClosureRecord = {
    id, station, startsAt, endsAt, reason,
    declaredBy: cx.actor.id, declaredAt: cx.now, version: 1, extensions: [],
  };
  const changes: Change[] = [{kind: 'closure', value: closure}];
  const audits: Audit[] = [audit(cx, 'closure-declared', {closureId: id, reason})];
  const impact = applyClosureImpact(view, cx, closure, changes, audits);
  return respond({
    id, version: 1, status: 'declared',
    closure: closureView(closure, cx.now),
    affected: impact.affected,
    voidedOffers: impact.voidedOffers,
  }, changes, audits);
}

export function extendClosure(view: View, cx: CommandContext, row: JsonObject): CommandPending {
  assertRole(cx.actor, 'intake', 'supervisor');
  const id = key(row, 'closureId');
  const closure = present(view.closures.get(id), 'Closure');
  if (closure.station !== cx.actor.station) {
    fail('not_found', 'Closure was not found at this station', 404);
  }
  expectVersion(row, 'closureVersion', closure);
  const endsAt = instant({endsAt: row.endsAt ?? row.newEndsAt ?? row.endAt}, 'endsAt');
  if (endsAt <= closure.endsAt) {
    fail('invalid_time', 'Extension must move the closure end later than the current end', 422);
  }
  validateInterval(closure.startsAt, endsAt, cx.now);
  const reason = text(row, 'reason', 500);
  const extended: ClosureRecord = {
    ...closure,
    version: closure.version + 1,
    endsAt,
    extensions: [...closure.extensions, {endsAt, at: cx.now, by: cx.actor.id, reason}],
  };
  const changes: Change[] = [{kind: 'closure', value: extended}];
  const audits: Audit[] = [audit(cx, 'closure-extended', {closureId: id, reason})];
  const impact = applyClosureImpact(view, cx, extended, changes, audits);
  return respond({
    id, version: extended.version, status: 'extended',
    closure: closureView(extended, cx.now),
    affected: impact.affected,
    voidedOffers: impact.voidedOffers,
  }, changes, audits);
}

function closureView(closure: ClosureRecord, at: string) {
  const state = at < closure.startsAt ? 'upcoming' : at < closure.endsAt ? 'ongoing' : 'past';
  return {...closure, state};
}

/* ------------------------------------------------------------------ */
/* Reachable windows                                                   */
/* ------------------------------------------------------------------ */

export function setReachability(view: View, cx: CommandContext, row: JsonObject): CommandPending {
  assertRole(cx.actor, 'intake', 'supervisor');
  const item = caseAt(view, key(row, 'caseId'), cx.actor);
  expectVersion(row, 'caseVersion', item);
  const windows = parseWindows(row.windows ?? row.reachable ?? row.reachableWindows ?? row.availability);
  const revised: CaseRecord = {...item, version: item.version + 1, reachableWindows: windows};
  return respond({id: item.id, version: revised.version, status: 'reachability-updated', windows}, [
    {kind: 'case', value: revised},
  ], [audit(cx, 'reachability-updated', {caseId: item.id, reason: `windows:${windows.length}`})]);
}

/* ------------------------------------------------------------------ */
/* Waitlist registration and matching                                   */
/* ------------------------------------------------------------------ */

export function joinWaitlist(view: View, cx: CommandContext, row: JsonObject): CommandPending {
  assertRole(cx.actor, 'intake', 'supervisor');
  const id = key(row, 'id');
  assertNewId(view.waitlist, id, 'Waitlist entry');
  const item = caseAt(view, key(row, 'caseId'), cx.actor);
  expectVersion(row, 'caseVersion', item);
  if (item.status !== 'assessed' || !item.assessment) {
    fail('case_state', 'A waitlist household needs a recorded assessment before it can be matched');
  }
  const active = [...view.waitlist.values()].some(entry =>
    entry.station === cx.actor.station && entry.caseId === item.id &&
    (entry.status === 'waiting' || entry.status === 'offered'));
  if (active) {
    fail('waitlist_exists', 'This family already has an active waitlist entry');
  }
  const windows = windowsFromRow(row) ?? item.reachableWindows ?? [];
  const orderSeq = [...view.waitlist.values()]
    .filter(entry => entry.station === cx.actor.station)
    .reduce((max, entry) => Math.max(max, entry.orderSeq), 0) + 1;
  const entry: WaitlistEntry = {
    id, station: cx.actor.station, caseId: item.id, orderSeq,
    registeredAt: cx.now, registeredBy: cx.actor.id, windows,
    status: 'waiting', version: 1,
    note: optionalText(row, 'note'),
  };
  const changes: Change[] = [{kind: 'waitlist', value: entry}];
  if (windowsFromRow(row) !== undefined) {
    changes.push({kind: 'case', value: {...item, version: item.version + 1, reachableWindows: windows}});
  }
  return respond({id, version: 1, status: 'waiting', orderSeq, windows}, changes, [
    audit(cx, 'waitlist-joined', {caseId: item.id, waitlistId: id}),
  ]);
}

export interface MatchAssignment {
  readonly waitlistId: string;
  readonly caseId: string;
  readonly orderSeq: number;
  readonly assetId: string;
  readonly assetVersion: number;
  readonly slotId: string;
  readonly slotVersion: number;
  readonly startsAt: string;
  readonly endsAt: string;
}

export interface MatchSkip {
  readonly waitlistId: string;
  readonly caseId: string;
  readonly orderSeq: number;
  readonly reason: string;
}

export interface MatchResult {
  readonly sequence: number;
  readonly evaluatedAt: string;
  readonly station: string;
  readonly assignments: readonly MatchAssignment[];
  readonly skipped: readonly MatchSkip[];
  readonly freeSlots: readonly Slot[];
  readonly considered: number;
}

/**
 * Slot-first matching. Earliest free slot is offered to the first queue
 * household (priority then registration order) whose assessment fits a free
 * compatible asset and whose registered reachable windows contain the slot.
 * A household that cannot reach the front slot is skipped for that slot and
 * stays in the queue for a later reachable one; the slot goes to the next
 * reachable household. The result is a pure preview: it never locks resources.
 */
export function matchBackfill(
  view: View,
  actor: Actor,
  at: string,
  limit = 20,
): MatchResult {
  assertRole(actor, 'intake', 'supervisor');
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    return fail('invalid_limit', 'Match limit must be between 1 and 100', 400);
  }
  const station = actor.station;
  const queue = [...view.waitlist.values()]
    .filter(entry => entry.station === station && entry.status === 'waiting')
    .map(entry => ({entry, item: view.cases.get(entry.caseId)}))
    .filter((row): row is {entry: WaitlistEntry; item: CaseRecord} =>
      Boolean(row.item && row.item.station === station))
    .sort((left, right) =>
      Number(right.item.priority === 'urgent') - Number(left.item.priority === 'urgent') ||
      left.entry.orderSeq - right.entry.orderSeq ||
      left.entry.id.localeCompare(right.entry.id));
  const slots = [...view.slots.values()]
    .filter(slot => slot.station === station && slot.status === 'available' &&
      slot.startsAt > at && !slotInClosure(view, slot))
    .sort(slotCompare);
  const assets = [...view.assets.values()]
    .filter(asset => asset.station === station && asset.status === 'available' && !asset.withdrawal);

  const plannedAssets = new Set<string>();
  const assignedEntries = new Set<string>();
  const assignments: MatchAssignment[] = [];

  for (const slot of slots) {
    if (assignments.length >= limit) {
      break;
    }
    for (const {entry, item} of queue) {
      if (assignedEntries.has(entry.id)) {
        continue;
      }
      const assessment = item.assessment;
      if (item.status !== 'assessed' || !assessment || item.hold || item.pendingOfferId) {
        continue;
      }
      if (!slot.kinds.includes(assessment.kind) || slot.endsAt > item.targetAt) {
        continue;
      }
      const windows = entry.windows.length > 0 ? entry.windows : (item.reachableWindows ?? []);
      if (!slotReachable(slot, windows)) {
        continue;
      }
      const asset = assets
        .filter(candidate => !plannedAssets.has(candidate.id) && mismatch(candidate, assessment).length === 0)
        .sort(assetFitCompare(assessment))[0];
      if (!asset) {
        continue;
      }
      plannedAssets.add(asset.id);
      assignedEntries.add(entry.id);
      assignments.push({
        waitlistId: entry.id, caseId: item.id, orderSeq: entry.orderSeq,
        assetId: asset.id, assetVersion: asset.version,
        slotId: slot.id, slotVersion: slot.version,
        startsAt: slot.startsAt, endsAt: slot.endsAt,
      });
      break;
    }
  }

  const skipped: MatchSkip[] = queue
    .filter(({entry}) => !assignedEntries.has(entry.id))
    .map(({entry, item}) => ({
      waitlistId: entry.id, caseId: item.id, orderSeq: entry.orderSeq,
      reason: classifySkip(entry, item, slots, assets),
    }));

  return {
    sequence: view.sequence, evaluatedAt: at, station,
    assignments, skipped, freeSlots: slots, considered: queue.length,
  };
}

function classifySkip(
  entry: WaitlistEntry,
  item: CaseRecord,
  slots: readonly Slot[],
  assets: readonly import('./contracts.js').Asset[],
): string {
  const assessment = item.assessment;
  if (item.status !== 'assessed' || !assessment) {
    return 'no-assessment';
  }
  if (!assets.some(asset => mismatch(asset, assessment).length === 0)) {
    return 'no-compatible-asset';
  }
  const feasible = slots.filter(slot =>
    slot.kinds.includes(assessment.kind) && slot.endsAt <= item.targetAt);
  if (feasible.length === 0) {
    return 'no-suitable-slot';
  }
  const windows = entry.windows.length > 0 ? entry.windows : (item.reachableWindows ?? []);
  if (windows.length > 0 && !feasible.some(slot => slotReachable(slot, windows))) {
    return 'no-reachable-slot';
  }
  // Remaining resources exist but were locked by pending offers or taken by
  // earlier assignments in the same matching round.
  return 'capacity';
}

/**
 * Runs the slot-first match and materialises one pending backfill offer per
 * assignment, locking the asset and slot for the common reply deadline.
 * Everything is committed atomically; nothing is confirmed until the family
 * replies through the offer command.
 */
export function backfillWaitlist(view: View, cx: CommandContext, row: JsonObject): CommandPending {
  assertRole(cx.actor, 'intake', 'supervisor');
  const limit = row.limit === undefined ? 20 : integer(row, 'limit', 1, 100);
  const match = matchBackfill(view, cx.actor, cx.now, limit);
  const deadlineAt = parseDeadline(row, cx.now, 120);
  const explicitId = typeof row.id === 'string' && ID_PATTERN.test(row.id) ? row.id : undefined;
  const batchId = explicitId ?? 'backfill-' + (view.sequence + 1);
  const changes: Change[] = [];
  const audits: Audit[] = [];
  const offersOut: JsonObject[] = [];

  match.assignments.forEach((assignment, index) => {
    const offerId = batchId + '-o' + (index + 1);
    assertNewId(view.offers, offerId, 'Offer');
    const entry = present(view.waitlist.get(assignment.waitlistId), 'Waitlist entry');
    const item = present(view.cases.get(assignment.caseId), 'Case');
    const slot = present(view.slots.get(assignment.slotId), 'Slot');
    const asset = present(view.assets.get(assignment.assetId), 'Asset');
    const assessment = present(item.assessment, 'Assessment');
    const offer: OfferRecord = {
      id: offerId, station: cx.actor.station, kind: 'backfill', status: 'pending',
      caseId: item.id, waitlistId: entry.id, assetId: asset.id, slotId: slot.id,
      assetVersion: asset.version, slotVersion: slot.version,
      assessmentRevision: assessment.revision, orderRank: entry.orderSeq,
      deadlineAt, createdAt: cx.now, createdBy: cx.actor.id, version: 1,
    };
    changes.push({kind: 'offer', value: offer});
    changes.push({kind: 'slot', value: {
      ...slot, version: slot.version + 1, status: 'offered', caseId: item.id, offerId,
    }});
    changes.push({kind: 'asset', value: {
      ...asset, version: asset.version + 1, status: 'held', caseId: item.id,
    }});
    changes.push({kind: 'case', value: {...item, version: item.version + 1, pendingOfferId: offerId}});
    changes.push({kind: 'waitlist', value: {
      ...entry, version: entry.version + 1, status: 'offered', offerId, lastOfferId: offerId,
    }});
    audits.push(audit(cx, 'backfill-offer-issued', {
      caseId: item.id, assetId: asset.id, slotId: slot.id, offerId, waitlistId: entry.id, reason: deadlineAt,
    }));
    offersOut.push({
      offerId, waitlistId: entry.id, caseId: item.id, assetId: asset.id, slotId: slot.id,
      deadlineAt, orderSeq: entry.orderSeq,
    });
  });

  audits.push(audit(cx, 'backfill-run', {
    reason: offersOut.length ? 'issued ' + offersOut.length + ' offers' : 'no assignments',
  }));

  return respond({
    id: batchId, version: view.sequence + 1,
    status: offersOut.length ? 'issued' : 'no-match',
    deadlineAt, offers: offersOut, offerIds: offersOut.map(offer => offer.offerId),
    assignments: match.assignments,
    skipped: match.skipped, considered: match.considered,
  }, changes, audits);
}

/** Officer-driven single backfill offer for one waiting household and pair. */
export function offerBackfill(view: View, cx: CommandContext, row: JsonObject): CommandPending {
  assertRole(cx.actor, 'intake', 'supervisor');
  const id = key(row, 'id');
  assertNewId(view.offers, id, 'Offer');
  const waitlistId = key(row, 'waitlistId');
  const entry = present(view.waitlist.get(waitlistId), 'Waitlist entry');
  if (entry.station !== cx.actor.station) {
    fail('not_found', 'Waitlist entry was not found at this station', 404);
  }
  if (entry.status !== 'waiting') {
    fail('waitlist_state', 'The waitlist household is not waiting for an offer');
  }
  const item = caseAt(view, entry.caseId, cx.actor);
  expectVersion(row, 'caseVersion', item);
  if (item.status !== 'assessed' || !item.assessment || item.hold || item.pendingOfferId) {
    fail('case_state', 'The case cannot take another allocation right now');
  }
  if (row.waitlistVersion !== undefined) {
    const expectedEntryVersion = integer(row, 'waitlistVersion', 1, Number.MAX_SAFE_INTEGER);
    if (expectedEntryVersion !== entry.version) {
      fail('stale_version', 'Read the latest waitlist entry before retrying');
    }
  }
  const slot = slotAt(view, key(row, 'slotId'), cx.actor);
  expectVersion(row, 'slotVersion', slot);
  const asset = assetAt(view, key(row, 'assetId'), cx.actor);
  expectVersion(row, 'assetVersion', asset);
  validatePair(view, cx.now, item, asset, slot);
  const windows = entry.windows.length > 0 ? entry.windows : (item.reachableWindows ?? []);
  if (!slotReachable(slot, windows)) {
    fail('unreachable_slot', 'The household registered reachable windows that exclude this slot', 422);
  }
  const deadlineAt = parseDeadline(row, cx.now, 120);
  const offer: OfferRecord = {
    id, station: cx.actor.station, kind: 'backfill', status: 'pending',
    caseId: item.id, waitlistId: entry.id, assetId: asset.id, slotId: slot.id,
    assetVersion: asset.version, slotVersion: slot.version,
    assessmentRevision: item.assessment.revision, orderRank: entry.orderSeq,
    deadlineAt, createdAt: cx.now, createdBy: cx.actor.id, version: 1,
  };
  const changes: Change[] = [
    {kind: 'offer', value: offer},
    {kind: 'slot', value: {...slot, version: slot.version + 1, status: 'offered', caseId: item.id, offerId: id}},
    {kind: 'asset', value: {...asset, version: asset.version + 1, status: 'held', caseId: item.id}},
    {kind: 'case', value: {...item, version: item.version + 1, pendingOfferId: id}},
    {kind: 'waitlist', value: {...entry, version: entry.version + 1, status: 'offered', offerId: id, lastOfferId: id}},
  ];
  return respond({id, version: 1, status: 'pending', kind: 'backfill', deadlineAt}, changes, [
    audit(cx, 'backfill-offer-issued', {caseId: item.id, assetId: asset.id, slotId: slot.id, offerId: id, waitlistId: entry.id, reason: deadlineAt}),
  ]);
}

/* ------------------------------------------------------------------ */
/* Reschedule offers for closure-affected families                    */
/* ------------------------------------------------------------------ */

function validatePair(
  view: View,
  now: string,
  item: CaseRecord,
  asset: import('./contracts.js').Asset,
  slot: Slot,
): void {
  const assessment = present(item.assessment, 'Assessment');
  const issues = mismatch(asset, assessment);
  if (issues.length) {
    fail('equipment_mismatch', issues.join(', '), 422);
  }
  if (asset.status !== 'available') {
    fail('unavailable', 'The equipment must be free for a new offer');
  }
  if (asset.withdrawal) {
    fail('withdrawn_asset', 'The equipment is under a withdrawal notice');
  }
  if (slot.status !== 'available') {
    fail('unavailable', 'The appointment slot must be free');
  }
  if (slot.startsAt <= now) {
    fail('invalid_time', 'Appointment start must be in the future', 422);
  }
  if (!slot.kinds.includes(assessment.kind)) {
    fail('appointment_mismatch', 'Appointment is not for this equipment kind', 422);
  }
  if (slot.endsAt > item.targetAt) {
    fail('appointment_too_late', 'Appointment ends after the case target date', 422);
  }
  if (slotInClosure(view, slot)) {
    fail('closure_blocked', 'The proposed appointment lies inside a recorded station closure', 409);
  }
}

export function offerReschedule(view: View, cx: CommandContext, row: JsonObject): CommandPending {
  assertRole(cx.actor, 'intake', 'supervisor');
  const id = key(row, 'id');
  assertNewId(view.offers, id, 'Offer');
  const item = caseAt(view, key(row, 'caseId'), cx.actor);
  expectVersion(row, 'caseVersion', item);
  if (!item.closureId) {
    fail('case_state', 'Reschedule offers are issued for families affected by a recorded closure');
  }
  if (item.pendingOfferId) {
    fail('offer_pending', 'This family already has an offer awaiting reply; settle or expire it first');
  }
  if (item.status !== 'reserved' && item.status !== 'assessed') {
    fail('case_state', 'This case cannot be rescheduled while it is ' + item.status);
  }
  const closure = present(view.closures.get(item.closureId), 'Closure');
  if (closure.station !== cx.actor.station) {
    fail('not_found', 'Closure was not found at this station', 404);
  }
  const slot = slotAt(view, key(row, 'slotId'), cx.actor);
  expectVersion(row, 'slotVersion', slot);
  const assessment = present(item.assessment, 'Assessment');

  const suppliedWindows = windowsFromRow(row);
  const windows = suppliedWindows ?? item.reachableWindows ?? [];
  if (!slotReachable(slot, windows)) {
    fail('unreachable_slot', 'The proposed time is outside the family registered reachable interval', 422);
  }

  let asset: import('./contracts.js').Asset;
  const assetChanges: Change[] = [];
  if (row.assetId !== undefined) {
    const suppliedAsset = assetAt(view, key(row, 'assetId'), cx.actor);
    if (row.assetVersion !== undefined) {
      expectVersion(row, 'assetVersion', suppliedAsset);
    }
    if (item.hold?.assetId === suppliedAsset.id && suppliedAsset.status === 'held' &&
      suppliedAsset.caseId === item.id) {
      // The family's original equipment is retained: no new asset lock.
      asset = suppliedAsset;
    } else {
      validatePair(view, cx.now, item, suppliedAsset, slot);
      asset = suppliedAsset;
      assetChanges.push({
        kind: 'asset',
        value: {...asset, version: asset.version + 1, status: 'held', caseId: item.id},
      });
    }
  } else {
    const hold = present(item.hold, 'Original allocation');
    asset = assetAt(view, hold.assetId, cx.actor);
    if (asset.id !== hold.assetId || asset.status !== 'held' || asset.caseId !== item.id) {
      fail('unavailable', 'The original equipment is no longer held for this family; confirm a replacement asset');
    }
    if (asset.withdrawal) {
      fail('asset_withdrawn', 'The original equipment is under withdrawal; confirm a usable replacement before offering');
    }
    const issues = mismatch(asset, assessment);
    if (issues.length) {
      fail('equipment_mismatch', 'Original equipment no longer matches the assessment: ' + issues.join(', '), 422);
    }
  }

  // Slot-specific checks shared with the pair validator, plus reachability.
  if (slot.status !== 'available') {
    fail('unavailable', 'The proposed appointment slot must be free');
  }
  if (slot.startsAt <= cx.now) {
    fail('invalid_time', 'Appointment start must be in the future', 422);
  }
  if (!slot.kinds.includes(assessment.kind)) {
    fail('appointment_mismatch', 'Appointment is not for this equipment kind', 422);
  }
  if (slot.endsAt > item.targetAt) {
    fail('appointment_too_late', 'Appointment ends after the case target date', 422);
  }
  if (slotInClosure(view, slot)) {
    fail('closure_blocked', 'The proposed appointment lies inside a recorded station closure', 409);
  }

  const deadlineAt = parseDeadline(row, cx.now, 120);
  const orderRank = item.orderSeq ?? item.preservedOrder ?? originalOrder(view, item.id, item.openedAt);
  const offer: OfferRecord = {
    id, station: cx.actor.station, kind: 'reschedule', status: 'pending',
    caseId: item.id, closureId: closure.id, assetId: asset.id, slotId: slot.id,
    assetVersion: asset.version, slotVersion: slot.version,
    assessmentRevision: assessment.revision, orderRank, deadlineAt,
    createdAt: cx.now, createdBy: cx.actor.id,
    respondedAt: undefined, reason: optionalText(row, 'note'),
    originalSlotId: item.hold?.slotId, version: 1,
  };
  const nextCase: CaseRecord = {
    ...item, version: item.version + 1, pendingOfferId: id,
    ...(suppliedWindows !== undefined ? {reachableWindows: suppliedWindows} : {}),
  };
  const changes: Change[] = [
    {kind: 'offer', value: offer},
    {kind: 'slot', value: {...slot, version: slot.version + 1, status: 'offered', caseId: item.id, offerId: id}},
    ...assetChanges,
    {kind: 'case', value: nextCase},
  ];
  return respond({
    id, version: 1, status: 'pending', kind: 'reschedule', deadlineAt,
    caseId: item.id, assetId: asset.id, slotId: slot.id, orderRank,
  }, changes, [
    audit(cx, 'reschedule-offer-issued', {
      caseId: item.id, assetId: asset.id, slotId: slot.id, offerId: id,
      closureId: closure.id, reason: offer.reason ?? deadlineAt,
    }),
  ]);
}

/* ------------------------------------------------------------------ */
/* Offer replies: accept / reject / expire / void                      */
/* ------------------------------------------------------------------ */

const terminalAction: Record<Exclude<OfferStatus, 'pending' | 'accepted'>, string> = {
  rejected: 'offer-rejected',
  expired: 'offer-expired',
  voided: 'offer-voided',
};

const terminalResolution: Record<Exclude<OfferStatus, 'pending' | 'accepted'>, OfferRecord['resolution']> = {
  rejected: 'released',
  expired: 'expired',
  voided: 'voided',
};

interface TerminateOutcome {
  readonly changes: Change[];
  readonly audits: Audit[];
  readonly caseId: string;
}

/**
 * Transitions a pending offer to a terminal state and releases its locks.
 * The family's original allocation asset (still linked by the case hold) is
 * never released here; offer-locked replacement/backfill assets return to pool.
 */
function terminateOffer(
  view: View,
  cx: CommandContext,
  offer: OfferRecord,
  status: Exclude<OfferStatus, 'pending' | 'accepted'>,
  reason: string,
  options: {readonly slotCancelled?: boolean; readonly skipCaseChange?: boolean; readonly skipAssetChange?: boolean} = {},
): TerminateOutcome {
  const item = caseAt(view, offer.caseId, cx.actor);
  const slot = present(view.slots.get(offer.slotId), 'Offer slot');
  const asset = present(view.assets.get(offer.assetId), 'Offer equipment');
  const changes: Change[] = [];
  const audits: Audit[] = [];

  const nextOffer: OfferRecord = {
    ...offer,
    version: offer.version + 1,
    status,
    respondedAt: cx.now,
    decidedBy: cx.actor.id,
    resolution: terminalResolution[status],
    reason,
  };
  changes.push({kind: 'offer', value: nextOffer});

  const cancelSlot = options.slotCancelled === true || cx.now >= slot.startsAt ||
    (slotInClosure(view, slot) !== undefined);
  const nextSlot: Slot = {
    ...slot,
    version: slot.version + 1,
    status: cancelSlot ? 'cancelled' : 'available',
    caseId: undefined,
    offerId: undefined,
  };
  changes.push({kind: 'slot', value: nextSlot});

  if (!options.skipAssetChange && item.hold?.assetId !== asset.id) {
    changes.push({kind: 'asset', value: {
      ...asset, version: asset.version + 1, status: 'available', caseId: undefined,
    }});
  }

  if (!options.skipCaseChange) {
    changes.push({kind: 'case', value: {...item, version: item.version + 1, pendingOfferId: undefined}});
  }

  if (offer.waitlistId) {
    const entry = present(view.waitlist.get(offer.waitlistId), 'Waitlist entry');
    changes.push({kind: 'waitlist', value: {
      ...entry, version: entry.version + 1, status: 'waiting', offerId: undefined,
    }});
  }

  audits.push(audit(cx, terminalAction[status], {
    caseId: item.id, assetId: asset.id, slotId: slot.id, offerId: offer.id,
    waitlistId: offer.waitlistId, reason,
  }));
  return {changes, audits, caseId: item.id};
}

export function rejectOffer(view: View, cx: CommandContext, row: JsonObject): CommandPending {
  return decideOffer(view, cx, row, 'reject');
}

export function acceptOffer(view: View, cx: CommandContext, row: JsonObject): CommandPending {
  return decideOffer(view, cx, row, 'accept');
}

export function respondOffer(view: View, cx: CommandContext, row: JsonObject): CommandPending {
  return decideOffer(view, cx, row, undefined);
}

function decideOffer(
  view: View,
  cx: CommandContext,
  row: JsonObject,
  forced: 'accept' | 'reject' | undefined,
): CommandPending {
  assertRole(cx.actor, 'intake', 'supervisor');
  const offerId = key({offerId: row.offerId ?? row.id}, 'offerId');
  const offer = present(view.offers.get(offerId), 'Offer');
  if (offer.station !== cx.actor.station) {
    fail('not_found', 'Offer was not found at this station', 404);
  }
  expectVersion(row, 'offerVersion', offer);
  const decision = forced ?? (() => {
    const value = row.decision;
    if (value === 'accept' || value === 'reject') {
      return value;
    }
    return fail('invalid_field', "decision must be 'accept' or 'reject'", 400);
  })();
  const item = caseAt(view, offer.caseId, cx.actor);
  if (row.caseVersion !== undefined) {
    expectVersion(row, 'caseVersion', item);
  }

  if (offer.status !== 'pending') {
    fail('offer_state', 'This offer is already ' + offer.status);
  }
  if (item.pendingOfferId !== offer.id) {
    fail('offer_state', 'This offer is not the active pending offer for the family');
  }
  if (cx.now >= offer.deadlineAt) {
    fail('offer_deadline', 'The reply deadline has passed; expire the offer to release its resources');
  }
  const reason = optionalText(row, 'reason') ?? optionalText(row, 'note') ??
    (decision === 'accept' ? 'family accepted' : 'family declined');

  if (decision === 'reject') {
    const outcome = terminateOffer(view, cx, offer, 'rejected', reason);
    return respond({id: offer.id, version: offer.version + 1, status: 'rejected', caseId: item.id},
      outcome.changes, outcome.audits);
  }

  return acceptPendingOffer(view, cx, offer, item, reason);
}

function acceptPendingOffer(
  view: View,
  cx: CommandContext,
  offer: OfferRecord,
  item: CaseRecord,
  reason: string,
): CommandPending {
  const assessment = present(item.assessment, 'Assessment');
  const asset = assetAt(view, offer.assetId, cx.actor);
  const slot = slotAt(view, offer.slotId, cx.actor);

  // Re-validate against the ACTUAL current records: a previous preview never
  // confirms anything and assessments/stock/closures may have changed.
  const issues = mismatch(asset, assessment);
  if (issues.length) {
    fail('equipment_mismatch', 'Assessment no longer fits the offered equipment: ' + issues.join(', '), 422);
  }
  if (slot.status !== 'offered' || slot.offerId !== offer.id) {
    fail('offer_state', 'The proposed slot is no longer locked by this offer');
  }
  if (asset.status !== 'held' || asset.caseId !== item.id) {
    fail('offer_state', 'The proposed equipment is no longer locked for this family');
  }
  if (slot.startsAt <= cx.now) {
    fail('appointment_window', 'The proposed appointment has already started', 422);
  }
  if (!slot.kinds.includes(assessment.kind)) {
    fail('appointment_mismatch', 'Appointment is not for this equipment kind', 422);
  }
  if (slot.endsAt > item.targetAt) {
    fail('appointment_too_late', 'Appointment ends after the case target date', 422);
  }
  if (slotInClosure(view, slot)) {
    fail('closure_blocked', 'The proposed appointment is now inside a closure interval', 409);
  }
  const windows = item.reachableWindows ?? [];
  if (!slotReachable(slot, windows)) {
    fail('unreachable_slot', 'The current reachable windows no longer include this slot', 422);
  }

  const durationMinutes = (Date.parse(slot.endsAt) - Date.parse(slot.startsAt)) / 60_000;
  const expiresAt = addMinutes(slot.startsAt, Math.min(15, durationMinutes));
  const settlement = {
    type: offer.kind === 'reschedule' ? 'reschedule' as const : 'backfill' as const,
    at: cx.now, offerId: offer.id, closureId: offer.closureId, waitlistId: offer.waitlistId,
  };
  const revisedCase: CaseRecord = {
    ...item,
    version: item.version + 1,
    status: 'reserved',
    hold: {
      assetId: asset.id, slotId: slot.id, assessmentRevision: assessment.revision,
      expiresAt, madeAt: cx.now,
    },
    pendingOfferId: undefined,
    settlement,
  };
  const revisedSlot: Slot = {...slot, version: slot.version + 1, status: 'held', offerId: undefined};
  const revisedOffer: OfferRecord = {
    ...offer, version: offer.version + 1, status: 'accepted',
    respondedAt: cx.now, decidedBy: cx.actor.id,
    resolution: offer.kind === 'reschedule' ? 'rescheduled' : 'backfilled', reason,
  };

  const changes: Change[] = [
    {kind: 'case', value: revisedCase},
    {kind: 'slot', value: revisedSlot},
    {kind: 'offer', value: revisedOffer},
  ];

  // A reschedule replaces the closure-blocked original appointment. Its slot
  // is cancelled (the audit trail keeps it queryable); the original asset was
  // already held and stays with the family.
  if (offer.kind === 'reschedule' && offer.originalSlotId && item.hold?.slotId === offer.originalSlotId) {
    const originalSlot = view.slots.get(offer.originalSlotId);
    if (originalSlot && originalSlot.status === 'held') {
      changes.push({kind: 'slot', value: {
        ...originalSlot, version: originalSlot.version + 1, status: 'cancelled', caseId: undefined,
      }});
    }
  }

  if (offer.waitlistId) {
    const entry = present(view.waitlist.get(offer.waitlistId), 'Waitlist entry');
    changes.push({kind: 'waitlist', value: {
      ...entry, version: entry.version + 1, status: 'fulfilled',
      offerId: undefined, resolvedAt: cx.now, resolution: 'backfilled',
    }});
  }

  return respond({
    id: offer.id, version: revisedOffer.version, status: 'accepted',
    kind: offer.kind, caseId: item.id, caseVersion: revisedCase.version,
    assetId: asset.id, slotId: slot.id, resolution: revisedOffer.resolution,
  }, changes, [
    audit(cx, 'offer-accepted', {
      caseId: item.id, assetId: asset.id, slotId: slot.id, offerId: offer.id,
      closureId: offer.closureId, waitlistId: offer.waitlistId, reason,
    }),
  ]);
}

export function expireOffer(view: View, cx: CommandContext, row: JsonObject): CommandPending {
  assertRole(cx.actor, 'intake', 'supervisor');
  const offerId = key({offerId: row.offerId ?? row.id}, 'offerId');
  const offer = present(view.offers.get(offerId), 'Offer');
  if (offer.station !== cx.actor.station) {
    fail('not_found', 'Offer was not found at this station', 404);
  }
  expectVersion(row, 'offerVersion', offer);
  if (offer.status !== 'pending') {
    fail('offer_state', 'This offer is already ' + offer.status);
  }
  if (cx.now < offer.deadlineAt) {
    fail('expiry_not_due', 'The offer reply deadline has not been reached');
  }
  const reason = optionalText(row, 'reason') ?? 'reply deadline elapsed';
  const outcome = terminateOffer(view, cx, offer, 'expired', reason);
  return respond({id: offer.id, version: offer.version + 1, status: 'expired', caseId: offer.caseId},
    outcome.changes, outcome.audits);
}

/** Expires every due pending offer at the station in one atomic commit. */
export function sweepDueOffers(view: View, cx: CommandContext, row: JsonObject): CommandPending {
  assertRole(cx.actor, 'intake', 'supervisor');
  const due = [...view.offers.values()]
    .filter(offer => offer.station === cx.actor.station && offer.status === 'pending' && cx.now >= offer.deadlineAt)
    .sort((a, b) => a.deadlineAt.localeCompare(b.deadlineAt) || a.id.localeCompare(b.id));
  const changes: Change[] = [];
  const audits: Audit[] = [];
  const expired: string[] = [];
  for (const offer of due) {
    const outcome = terminateOffer(view, cx, offer, 'expired', 'swept at deadline');
    changes.push(...outcome.changes);
    audits.push(...outcome.audits);
    expired.push(offer.id);
  }
  if (expired.length === 0) {
    audits.push(audit(cx, 'offer-sweep', {reason: 'no due offers'}));
  } else {
    audits.push(audit(cx, 'offer-sweep', {reason: 'expired:' + expired.join(',')}));
  }
  return respond({
    id: 'offer-sweep-' + (view.sequence + 1), version: view.sequence + 1,
    status: expired.length ? 'swept' : 'no-due-offers', expired, count: expired.length,
  }, changes, audits);
}

/**
 * Used by the legacy `expire` command when a closure case has a pending offer:
 * expires that offer once its deadline is due.
 */
export function expireCasePendingOffer(view: View, cx: CommandContext, item: CaseRecord): CommandPending {
  const offerId = present(item.pendingOfferId, 'Pending offer');
  const offer = present(view.offers.get(offerId), 'Offer');
  if (offer.status !== 'pending') {
    fail('offer_state', 'The pending offer is no longer open');
  }
  if (cx.now < offer.deadlineAt) {
    fail('expiry_not_due', 'The offer reply deadline has not been reached');
  }
  const outcome = terminateOffer(view, cx, offer, 'expired', 'case expiry requested');
  return respond({id: offer.id, version: offer.version + 1, status: 'expired', caseId: item.id},
    outcome.changes, outcome.audits);
}

/* ------------------------------------------------------------------ */
/* Withdrawal integration                                              */
/* ------------------------------------------------------------------ */

/**
 * Voids every pending offer referencing an asset that is being withdrawn.
 * The withdrawn asset revision itself is emitted by the caller. Offers whose
 * case still holds the asset as its original allocation skip the case change
 * because the caller's detachment revision clears the pending offer pointer.
 */
export function effectsForAssetWithdrawal(
  view: View,
  cx: CommandContext,
  assetId: string,
  noticeCode: string,
): {readonly changes: Change[]; readonly audits: Audit[]; readonly voidedOfferIds: string[]} {
  const changes: Change[] = [];
  const audits: Audit[] = [];
  const voidedOfferIds: string[] = [];
  for (const offer of [...view.offers.values()]) {
    if (offer.assetId !== assetId || offer.status !== 'pending' || offer.station !== cx.actor.station) {
      continue;
    }
    const item = view.cases.get(offer.caseId);
    const originalHold = item?.hold?.assetId === assetId;
    const outcome = terminateOffer(view, cx, offer, 'voided', 'asset-withdrawn:' + noticeCode, {
      skipCaseChange: originalHold,
      skipAssetChange: true,
      slotCancelled: false,
    });
    changes.push(...outcome.changes);
    audits.push(...outcome.audits);
    voidedOfferIds.push(offer.id);
  }
  return {changes, audits, voidedOfferIds};
}

/* ------------------------------------------------------------------ */
/* Read projections for the work entry                                */
/* ------------------------------------------------------------------ */

export interface ContactTask {
  readonly caseId: string;
  readonly reference: string;
  readonly contactChannel: string;
  readonly district: string;
  readonly kind: string;
  readonly priority: string;
  readonly closureId: string;
  readonly closureEndsAt: string;
  readonly orderSeq: number;
  readonly state: 'awaiting-contact' | 'offer-pending' | 'offer-due' | 'awaiting-asset' | 'rescheduled' | 'released';
  readonly offerId?: string;
  readonly deadlineAt?: string;
  readonly originalSlotId?: string;
  readonly originalStartAt?: string;
}

export interface OfferView extends OfferRecord {
  readonly deadlineState: 'pending' | 'due';
  readonly caseReference?: string;
  readonly contactChannel?: string;
}

export interface WaitlistView {
  readonly entry: WaitlistEntry;
  readonly caseId: string;
  readonly reference: string;
  readonly contactChannel?: string;
  readonly kind: string;
  readonly priority: string;
  readonly queuePosition: number;
  readonly hasAssessment: boolean;
}

export interface SettlementRow {
  readonly caseId: string;
  readonly reference: string;
  readonly kind: string;
  readonly priority: string;
  readonly currentStatus: CaseRecord['status'];
  readonly resolvedAs: 'original' | 'reschedule' | 'backfill' | 'pending';
  readonly at?: string;
  readonly offerId?: string;
  readonly closureId?: string;
  readonly waitlistId?: string;
}

export interface ClosureDesk {
  readonly asOf: string;
  readonly sequence: number;
  readonly station: string;
  readonly closures: readonly ReturnType<typeof closureView>[];
  readonly contacts: readonly ContactTask[];
  readonly offers: readonly OfferView[];
  readonly pendingOffers: readonly OfferView[];
  readonly dueOffers: readonly OfferView[];
  readonly waitlist: readonly WaitlistView[];
  readonly reopenableSlots: readonly Slot[];
  readonly settlements: readonly SettlementRow[];
  readonly counts: {
    readonly closures: number;
    readonly affectedFamilies: number;
    readonly contactsToCall: number;
    readonly pendingRescheduleOffers: number;
    readonly pendingBackfillOffers: number;
    readonly dueOffers: number;
    readonly waitingHouseholds: number;
    readonly reopenableSlots: number;
    readonly rescheduled: number;
    readonly backfilled: number;
  };
}

function offerView(view: View, offer: OfferRecord, at: string, includeContact: boolean): OfferView {
  const item = view.cases.get(offer.caseId);
  return {
    ...offer,
    deadlineState: at >= offer.deadlineAt ? 'due' : 'pending',
    caseReference: item?.applicant.reference,
    contactChannel: includeContact ? item?.applicant.contactChannel : undefined,
  };
}

export function closureDesk(view: View, actor: Actor, at: string): ClosureDesk {
  assertRole(actor, 'intake', 'supervisor');
  const station = actor.station;
  const includeContact = actor.role === 'intake' || actor.role === 'supervisor';
  const closures = closuresAtStation(view, station).map(closure => closureView(closure, at));

  const contacts: ContactTask[] = [];
  for (const item of view.cases.values()) {
    if (item.station !== station || (!item.closureId && item.preservedOrder === undefined)) {
      continue;
    }
    const closure = item.closureId ? view.closures.get(item.closureId) : undefined;
    const offer = item.pendingOfferId ? view.offers.get(item.pendingOfferId) : undefined;
    let state: ContactTask['state'];
    if (item.settlement?.type === 'reschedule') {
      state = 'rescheduled';
    } else if (offer && offer.status === 'pending') {
      state = at >= offer.deadlineAt ? 'offer-due' : 'offer-pending';
    } else if (!item.hold && item.preservedOrder !== undefined) {
      state = 'awaiting-asset';
    } else if (!item.hold && item.status === 'assessed') {
      state = 'released';
    } else {
      state = 'awaiting-contact';
    }
    const originalSlot = item.hold ? view.slots.get(item.hold.slotId) : undefined;
    contacts.push({
      caseId: item.id,
      reference: item.applicant.reference,
      contactChannel: item.applicant.contactChannel,
      district: item.applicant.district,
      kind: item.requestedKind,
      priority: item.priority,
      closureId: item.closureId ?? closure?.id ?? '',
      closureEndsAt: closure?.endsAt ?? '',
      orderSeq: item.orderSeq ?? item.preservedOrder ?? originalOrder(view, item.id, item.openedAt),
      state,
      offerId: offer?.id,
      deadlineAt: offer?.deadlineAt,
      originalSlotId: item.hold?.slotId,
      originalStartAt: originalSlot?.startsAt,
    });
  }
  contacts.sort((a, b) => a.orderSeq - b.orderSeq || a.caseId.localeCompare(b.caseId));

  const offers = [...view.offers.values()]
    .filter(offer => offer.station === station)
    .sort((a, b) => Number(a.status === 'pending') - Number(b.status === 'pending') ||
      a.deadlineAt.localeCompare(b.deadlineAt) || a.id.localeCompare(b.id))
    .map(offer => offerView(view, offer, at, includeContact));
  const pendingOffers = offers.filter(offer => offer.status === 'pending');
  const dueOffers = pendingOffers.filter(offer => offer.deadlineState === 'due');

  const waitlist: WaitlistView[] = [...view.waitlist.values()]
    .filter(entry => entry.station === station)
    .sort((a, b) => a.orderSeq - b.orderSeq || a.id.localeCompare(b.id))
    .map((entry, index) => {
      const item = view.cases.get(entry.caseId);
      return {
        entry,
        caseId: entry.caseId,
        reference: item?.applicant.reference ?? entry.caseId,
        contactChannel: includeContact ? item?.applicant.contactChannel : undefined,
        kind: item?.requestedKind ?? 'walker',
        priority: item?.priority ?? 'routine',
        queuePosition: index + 1,
        hasAssessment: Boolean(item?.assessment),
      };
    });

  const reopenableSlots = [...view.slots.values()]
    .filter(slot => slot.station === station && slot.status === 'available' &&
      slot.startsAt > at && !slotInClosure(view, slot))
    .sort(slotCompare);

  const settlements: SettlementRow[] = [];
  for (const item of view.cases.values()) {
    if (item.station !== station) {
      continue;
    }
    const allocated = Boolean(item.hold || item.fitting || item.handover || item.settlement ||
      ['reserved', 'fitting', 'on-loan', 'returning', 'closed'].includes(item.status));
    if (!allocated && !item.closureId) {
      continue;
    }
    if (item.settlement) {
      settlements.push({
        caseId: item.id, reference: item.applicant.reference, kind: item.requestedKind,
        priority: item.priority, currentStatus: item.status,
        resolvedAs: item.settlement.type, at: item.settlement.at, offerId: item.settlement.offerId,
        closureId: item.settlement.closureId, waitlistId: item.settlement.waitlistId,
      });
    } else if (allocated) {
      settlements.push({
        caseId: item.id, reference: item.applicant.reference, kind: item.requestedKind,
        priority: item.priority, currentStatus: item.status, resolvedAs: 'original',
      });
    } else {
      settlements.push({
        caseId: item.id, reference: item.applicant.reference, kind: item.requestedKind,
        priority: item.priority, currentStatus: item.status, resolvedAs: 'pending',
        closureId: item.closureId,
      });
    }
  }
  settlements.sort((a, b) => (b.at ?? '').localeCompare(a.at ?? '') || a.caseId.localeCompare(b.caseId));

  return {
    asOf: at, sequence: view.sequence, station, closures, contacts,
    offers, pendingOffers, dueOffers, waitlist, reopenableSlots, settlements,
    counts: {
      closures: closures.length,
      affectedFamilies: contacts.length,
      contactsToCall: contacts.filter(task => task.state === 'awaiting-contact' || task.state === 'offer-due').length,
      pendingRescheduleOffers: pendingOffers.filter(offer => offer.kind === 'reschedule').length,
      pendingBackfillOffers: pendingOffers.filter(offer => offer.kind === 'backfill').length,
      dueOffers: dueOffers.length,
      waitingHouseholds: waitlist.filter(row => row.entry.status === 'waiting').length,
      reopenableSlots: reopenableSlots.length,
      rescheduled: settlements.filter(row => row.resolvedAs === 'reschedule').length,
      backfilled: settlements.filter(row => row.resolvedAs === 'backfill').length,
    },
  };
}

export function listClosures(view: View, actor: {readonly station: string}): unknown {
  return {
    sequence: view.sequence,
    station: actor.station,
    items: closuresAtStation(view, actor.station).map(closure => {
      const affected = [...view.cases.values()].filter(item =>
        item.station === actor.station && item.closureId === closure.id);
      const pendingOffers = [...view.offers.values()].filter(offer =>
        offer.station === actor.station && offer.closureId === closure.id && offer.status === 'pending');
      return {
        ...closure,
        affectedCaseIds: affected.map(item => item.id).sort(),
        pendingOfferIds: pendingOffers.map(offer => offer.id).sort(),
      };
    }),
  };
}

export function closureDetail(view: View, actor: {readonly station: string}, id: string): unknown {
  const closure = present(view.closures.get(id), 'Closure');
  if (closure.station !== actor.station) {
    fail('not_found', 'Closure was not found at this station', 404);
  }
  const cases = [...view.cases.values()]
    .filter(item => item.station === actor.station && item.closureId === id)
    .sort((a, b) => (a.orderSeq ?? 0) - (b.orderSeq ?? 0) || a.id.localeCompare(b.id))
    .map(item => ({
      id: item.id, version: item.version, status: item.status,
      reference: item.applicant.reference, contactChannel: item.applicant.contactChannel,
      kind: item.requestedKind, priority: item.priority, orderSeq: item.orderSeq,
      hold: item.hold, pendingOfferId: item.pendingOfferId, settlement: item.settlement,
    }));
  const offers = [...view.offers.values()]
    .filter(offer => offer.station === actor.station && offer.closureId === id)
    .sort((a, b) => a.orderRank - b.orderRank || a.id.localeCompare(b.id));
  return {sequence: view.sequence, closure, cases, offers};
}

export function listOffers(view: View, actor: {readonly station: string}, statusFilter?: string, kindFilter?: string): unknown {
  const items = [...view.offers.values()]
    .filter(offer => offer.station === actor.station)
    .filter(offer => !statusFilter || offer.status === statusFilter)
    .filter(offer => !kindFilter || offer.kind === kindFilter)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  return {sequence: view.sequence, station: actor.station, items};
}

export function listWaitlist(view: View, actor: Actor, at: string): unknown {
  return {sequence: view.sequence, asOf: at, station: actor.station, items: closureDesk(view, actor, at).waitlist};
}

export function backfillPreview(view: View, actor: Actor, at: string, limit: number): MatchResult {
  return matchBackfill(view, actor, at, limit);
}
