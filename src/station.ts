import type {Actor, Asset, Audit, CaseRecord, Change, CommandContext, EventMeta, FitProfile, Slot} from './contracts.js';
import {
  assertFuture, assertRole, assertVersion, boolean, choice, equipmentKind, equipmentKinds,
  fail, instant, integer, key, keys, object, present, text, addMinutes,
} from './contracts.js';
import type {JsonObject, Result} from './contracts.js';
import {assetAt, caseAt, JournalStore, slotAt} from './state.js';
import type {Pending, View} from './state.js';
import {correctCase, expire, withdrawAsset, clearWithdrawal, redirect, cancelFitting} from './exceptions.js';
import {checkReceipt, custodyTime} from './custody.js';
import {mismatch} from './fit.js';
import {
  acceptOffer, backfillWaitlist, declareClosure, expireOffer, extendClosure, joinWaitlist,
  offerBackfill, offerReschedule, rejectOffer, respondOffer, setReachability, sweepDueOffers,
  closureCovering, parseWindows,
} from './closure.js';

export {mismatch};

export function audit(cx: CommandContext, action: string, metadata: EventMeta): Audit {
  return {action, actor: cx.actor.id, station: cx.actor.station, at: cx.now, metadata};
}

function done<T extends Result>(cx: CommandContext, action: string, item: T, metadata: EventMeta, ...changes: Change[]): Pending {
  return {
    result: {id: item.id, version: item.version, status: item.status},
    changes,
    audits: [audit(cx, action, metadata)],
  };
}

function registered<T>(map: ReadonlyMap<string, T>, id: string): void {
  if (map.has(id)) {
    fail('duplicate_id', 'Identifier already exists');
  }
}

export function openCase(view: View, cx: CommandContext, row: JsonObject): Pending {
  assertRole(cx.actor, 'intake');
  const id = key(row, 'id');
  registered(view.cases, id);
  const form = object(row.applicant);
  const applicant = {
    reference: key(form, 'reference'),
    contactChannel: text(form, 'contactChannel'),
    district: key(form, 'district'),
  };
  const requestedKind = equipmentKind(row, 'requestedKind');
  const targetAt = instant(row, 'targetAt');
  assertFuture(targetAt, cx.now, 'Target date');
  const duplicate = [...view.cases.values()].some(item =>
    item.station === cx.actor.station &&
    item.applicant.reference === applicant.reference &&
    item.requestedKind === requestedKind &&
    item.status !== 'closed' && item.status !== 'cancelled',
  );
  if (duplicate) {
    return fail('open_case_exists', 'This person already has an open case for this equipment');
  }
  const item: CaseRecord = {
    id, applicant, requestedKind, targetAt, openedAt: cx.now,
    priority: choice(row, 'priority', ['routine', 'urgent']),
    station: cx.actor.station, version: 1, status: 'open',
    ...(row.reachable !== undefined || row.reachableWindows !== undefined || row.windows !== undefined
      ? {reachableWindows: parseWindows(row.reachable ?? row.reachableWindows ?? row.windows)}
      : {}),
  };
  return done(cx, 'case-opened', item, {caseId: id}, {kind: 'case', value: item});
}

export function profile(row: JsonObject): FitProfile {
  const minWidthMm = integer(row, 'minWidthMm', 100, 1500);
  return {
    kind: equipmentKind(row),
    minWidthMm,
    maxWidthMm: integer(row, 'maxWidthMm', minWidthMm, 1500),
    loadKg: integer(row, 'loadKg', 1, 500),
    requiredFeatures: keys(row, 'requiredFeatures').sort(),
  };
}

function caseVersion(view: View, cx: CommandContext, row: JsonObject): CaseRecord {
  const item = caseAt(view, key(row, 'caseId'), cx.actor);
  assertVersion(item, integer(row, 'caseVersion', 1, Number.MAX_SAFE_INTEGER));
  return item;
}

function assetVersion(view: View, cx: CommandContext, row: JsonObject): Asset {
  const item = assetAt(view, key(row, 'assetId'), cx.actor);
  assertVersion(item, integer(row, 'assetVersion', 1, Number.MAX_SAFE_INTEGER));
  return item;
}

function slotVersion(view: View, cx: CommandContext, row: JsonObject): Slot {
  const item = slotAt(view, key(row, 'slotId'), cx.actor);
  assertVersion(item, integer(row, 'slotVersion', 1, Number.MAX_SAFE_INTEGER));
  return item;
}

function requireCase(item: CaseRecord, ...statuses: readonly CaseRecord['status'][]): void {
  if (!statuses.includes(item.status)) {
    fail('case_state', 'This action is unavailable while the case is ' + item.status);
  }
}

export function assess(view: View, cx: CommandContext, row: JsonObject): Pending {
  assertRole(cx.actor, 'assessor');
  const item = caseVersion(view, cx, row);
  requireCase(item, 'open', 'assessed');
  const measurements = profile(object(row.profile));
  if (measurements.kind !== item.requestedKind) {
    return fail('kind_conflict', 'Assessment must describe the equipment requested by this case', 422);
  }
  const assessment = {
    ...measurements, revision: (item.assessment?.revision ?? 0) + 1,
    at: cx.now, assessor: cx.actor.id, evidence: text(row, 'evidence', 500),
  };
  const revised: CaseRecord = {
    ...item, version: item.version + 1, status: 'assessed', assessment, fitting: undefined,
  };
  return done(cx, 'case-assessed', revised, {caseId: item.id}, {kind: 'case', value: revised});
}

export function registerAsset(view: View, cx: CommandContext, row: JsonObject): Pending {
  assertRole(cx.actor, 'stock');
  const id = key(row, 'id');
  registered(view.assets, id);
  const serial = text(row, 'serial');
  if ([...view.assets.values()].some(asset => asset.serial === serial)) {
    return fail('serial_exists', 'An asset with that serial is already registered');
  }
  const item: Asset = {
    id, serial, station: cx.actor.station, kind: equipmentKind(row),
    widthMm: integer(row, 'widthMm', 100, 1500),
    loadKg: integer(row, 'loadKg', 1, 500),
    features: keys(row, 'features').sort(),
    version: 1, status: 'inspection',
  };
  return done(cx, 'asset-registered', item, {assetId: id}, {kind: 'asset', value: item});
}

export function inspect(view: View, cx: CommandContext, row: JsonObject): Pending {
  assertRole(cx.actor, 'stock');
  const item = assetVersion(view, cx, row);
  if (item.status !== 'inspection' || item.caseId || item.withdrawal) {
    return fail('asset_state', 'Use return clearance for an asset linked to an active loan');
  }
  const clean = boolean(row, 'passed');
  const revised: Asset = {
    ...item, version: item.version + 1, status: clean ? 'available' : 'maintenance',
    inspectedAt: cx.now, inspectionNote: text(row, 'note', 500),
    availableSince: clean ? cx.now : undefined,
  };
  return done(cx, 'asset-inspected', revised, {assetId: item.id}, {kind: 'asset', value: revised});
}

export function sendToInspection(view: View, cx: CommandContext, row: JsonObject): Pending {
  assertRole(cx.actor, 'stock');
  const item = assetVersion(view, cx, row);
  if (item.withdrawal || (item.status !== 'maintenance' && item.status !== 'available')) {
    return fail('asset_state', 'Only available or repaired assets can be sent to inspection');
  }
  const revised: Asset = {
    ...item, version: item.version + 1, status: 'inspection', availableSince: undefined,
  };
  const reason = text(row, 'reason', 500);
  return done(cx, 'inspection-requested', revised, {assetId: item.id, reason}, {kind: 'asset', value: revised});
}

export function retire(view: View, cx: CommandContext, row: JsonObject): Pending {
  assertRole(cx.actor, 'supervisor');
  const item = assetVersion(view, cx, row);
  if (item.caseId || !['available', 'inspection', 'maintenance'].includes(item.status)) {
    return fail('asset_state', 'Allocated or retired assets cannot be retired');
  }
  const revised: Asset = {
    ...item, version: item.version + 1, status: 'retired', availableSince: undefined,
  };
  const reason = text(row, 'reason', 500);
  return done(cx, 'asset-retired', revised, {assetId: item.id, reason}, {kind: 'asset', value: revised});
}

export function addSlot(view: View, cx: CommandContext, row: JsonObject): Pending {
  assertRole(cx.actor, 'assessor', 'supervisor');
  const id = key(row, 'id');
  registered(view.slots, id);
  const specialist = key(row, 'specialist');
  if (cx.actor.role === 'assessor' && cx.actor.id !== specialist) {
    return fail('forbidden', 'An assessor can schedule only their own appointment', 403);
  }
  const startsAt = instant(row, 'startsAt');
  const endsAt = instant(row, 'endsAt');
  assertFuture(startsAt, cx.now, 'Appointment start');
  if (endsAt <= startsAt || endsAt > addMinutes(startsAt, 240)) {
    return fail('invalid_time', 'Appointment must end within four hours of opening', 422);
  }
  if ([...view.slots.values()].some(slot =>
    slot.specialist === specialist && slot.status !== 'cancelled' &&
    slot.startsAt < endsAt && slot.endsAt > startsAt,
  )) {
    return fail('overlapping_slots', 'This specialist already has an overlapping appointment');
  }
  const supported = keys(row, 'kinds', equipmentKinds.length);
  const kinds = equipmentKinds.filter(kind => supported.includes(kind));
  if (!kinds.length || kinds.length !== supported.length) {
    return fail('invalid_kinds', 'Appointment must list supported equipment kinds', 422);
  }
  const item: Slot = {
    id, station: cx.actor.station, specialist, startsAt, endsAt, kinds,
    version: 1, status: 'available',
  };
  return done(cx, 'appointment-created', item, {slotId: id}, {kind: 'slot', value: item});
}

export function cancelSlot(view: View, cx: CommandContext, row: JsonObject): Pending {
  assertRole(cx.actor, 'assessor', 'supervisor');
  const item = slotVersion(view, cx, row);
  if (cx.actor.role === 'assessor' && cx.actor.id !== item.specialist) {
    return fail('forbidden', 'An assessor can cancel only their own appointment', 403);
  }
  if (item.status !== 'available') {
    return fail('slot_state', 'Release any allocation before cancelling the appointment');
  }
  const reason = text(row, 'reason');
  const revised: Slot = {...item, version: item.version + 1, status: 'cancelled'};
  return done(cx, 'appointment-cancelled', revised, {slotId: item.id, reason}, {kind: 'slot', value: revised});
}

export function reserve(view: View, cx: CommandContext, row: JsonObject): Pending {
  assertRole(cx.actor, 'intake');
  const item = caseVersion(view, cx, row);
  requireCase(item, 'assessed');
  const asset = assetVersion(view, cx, row);
  const slot = slotVersion(view, cx, row);
  const assessment = present(item.assessment, 'Assessment');
  const issues = mismatch(asset, assessment);
  if (issues.length) {
    return fail('equipment_mismatch', issues.join(', '), 422);
  }
  if (asset.status !== 'available' || slot.status !== 'available') {
    return fail('unavailable', 'The equipment and appointment must both be free');
  }
  if (closureCovering(view, slot.station, slot.startsAt, slot.endsAt)) {
    return fail('closure_blocked', 'This appointment lies inside a recorded station closure', 409);
  }
  assertFuture(slot.startsAt, cx.now, 'Appointment start');
  if (!slot.kinds.includes(assessment.kind)) {
    return fail('appointment_mismatch', 'Appointment is not for this equipment kind', 422);
  }
  if (slot.endsAt > item.targetAt) {
    return fail('appointment_too_late', 'Appointment ends after the case target date', 422);
  }
  const expiresAt = addMinutes(slot.startsAt, Math.min(15, (Date.parse(slot.endsAt) - Date.parse(slot.startsAt)) / 60_000));
  const revised: CaseRecord = {
    ...item, version: item.version + 1, status: 'reserved',
    hold: {assetId: asset.id, slotId: slot.id, assessmentRevision: assessment.revision, expiresAt, madeAt: cx.now},
  };
  return done(cx, 'allocation-reserved', revised, {caseId: item.id, assetId: asset.id, slotId: slot.id},
    {kind: 'case', value: revised},
    {kind: 'asset', value: {...asset, version: asset.version + 1, status: 'held', caseId: item.id}},
    {kind: 'slot', value: {...slot, version: slot.version + 1, status: 'held', caseId: item.id}},
  );
}

function linked(view: View, cx: CommandContext, item: CaseRecord) {
  const hold = present(item.hold, 'Allocation');
  return {hold, asset: assetAt(view, hold.assetId, cx.actor), slot: slotAt(view, hold.slotId, cx.actor)};
}

export function release(view: View, cx: CommandContext, row: JsonObject): Pending {
  assertRole(cx.actor, 'intake', 'supervisor');
  const item = caseVersion(view, cx, row);
  requireCase(item, 'reserved');
  const {asset, slot} = linked(view, cx, item);
  const reason = text(row, 'reason');
  const revised: CaseRecord = {...item, version: item.version + 1, status: 'assessed', hold: undefined};
  const expired = cx.now >= slot.startsAt;
  return done(cx, 'allocation-released', revised, {caseId: item.id, assetId: asset.id, slotId: slot.id, reason},
    {kind: 'case', value: revised},
    {kind: 'asset', value: {...asset, version: asset.version + 1, status: 'available', caseId: undefined}},
    {kind: 'slot', value: {...slot, version: slot.version + 1, status: expired ? 'cancelled' : 'available', caseId: undefined}},
  );
}

export function fit(view: View, cx: CommandContext, row: JsonObject): Pending {
  assertRole(cx.actor, 'assessor');
  const item = caseVersion(view, cx, row);
  requireCase(item, 'reserved');
  const {hold, slot, asset} = linked(view, cx, item);
  if (slot.specialist !== cx.actor.id) {
    return fail('forbidden', 'Only the assigned specialist can register this appointment', 403);
  }
  if (closureCovering(view, slot.station, slot.startsAt, slot.endsAt)) {
    return fail('closure_closed', 'This appointment is inside a recorded station closure; process the closure reschedule', 409);
  }
  if (cx.now < slot.startsAt || cx.now >= hold.expiresAt) {
    return fail('appointment_window', 'The arrival window is not open');
  }
  const satisfactory = boolean(row, 'satisfactory');
  const fitting = {satisfactory, at: cx.now, assessor: cx.actor.id, evidence: text(row, 'evidence', 500)};
  const revised: CaseRecord = {
    ...item, version: item.version + 1, status: satisfactory ? 'fitting' : 'assessed',
    hold: satisfactory ? hold : undefined, fitting,
  };
  const changes: Change[] = [
    {kind: 'case', value: revised},
    {kind: 'slot', value: {...slot, version: slot.version + 1, status: 'used'}},
  ];
  if (!satisfactory) {
    changes.push({kind: 'asset', value: {...asset, version: asset.version + 1, caseId: undefined, status: 'inspection'}});
  }
  return done(cx, 'fitting-registered', revised, {caseId: item.id, assetId: asset.id, slotId: slot.id}, ...changes);
}

export function handover(view: View, cx: CommandContext, row: JsonObject): Pending {
  assertRole(cx.actor, 'dispatch');
  const item = caseVersion(view, cx, row);
  requireCase(item, 'fitting');
  const {asset} = linked(view, cx, item);
  const serial = text(row, 'serial');
  if (asset.withdrawal) {
    return fail('withdrawn_asset', 'A withdrawn asset cannot be handed over');
  }
  if (serial !== asset.serial || !item.fitting?.satisfactory) {
    return fail('handover_mismatch', 'The serial and satisfactory fitting must match the allocation');
  }
  const dueAt = instant(row, 'dueAt');
  assertFuture(dueAt, cx.now, 'Due date');
  custodyTime(cx.now, present(item.fitting, 'Fitting').at, 'Handover');
  const receipt = checkReceipt(view, cx.actor, key(row, 'receipt'), 'handover');
  const revised: CaseRecord = {
    ...item, version: item.version + 1, status: 'on-loan',
    handover: {officer: cx.actor.id, at: cx.now, dueAt, receipt},
  };
  return done(cx, 'equipment-handed-over', revised, {caseId: item.id, assetId: asset.id},
    {kind: 'case', value: revised},
    {kind: 'asset', value: {...asset, version: asset.version + 1, status: 'on-loan'}},
  );
}

export function acceptReturn(view: View, cx: CommandContext, row: JsonObject): Pending {
  assertRole(cx.actor, 'dispatch');
  const item = caseVersion(view, cx, row);
  requireCase(item, 'on-loan');
  const {asset} = linked(view, cx, item);
  if (text(row, 'serial') !== asset.serial) {
    return fail('return_mismatch', 'The returned serial does not match the loan');
  }
  custodyTime(cx.now, present(item.handover, 'Handover').at, 'Return');
  const receipt = checkReceipt(view, cx.actor, key(row, 'receipt'), 'returnReceipt');
  const revised: CaseRecord = {
    ...item, version: item.version + 1, status: 'returning',
    returnReceipt: {
      officer: cx.actor.id, at: cx.now, receipt,
      condition: choice(row, 'condition', ['clear', 'damaged', 'unknown']),
    },
  };
  return done(cx, 'equipment-returned', revised, {caseId: item.id, assetId: asset.id},
    {kind: 'case', value: revised},
    {kind: 'asset', value: {...asset, version: asset.version + 1, status: 'inspection'}},
  );
}

export function clearReturn(view: View, cx: CommandContext, row: JsonObject): Pending {
  assertRole(cx.actor, 'stock');
  const item = caseVersion(view, cx, row);
  requireCase(item, 'returning');
  const {asset} = linked(view, cx, item);
  const passed = boolean(row, 'passed');
  const note = text(row, 'note', 500);
  const revised: CaseRecord = {
    ...item, version: item.version + 1, status: 'closed', closedAt: cx.now, closeReason: 'return-cleared',
  };
  return done(cx, 'return-cleared', revised, {caseId: item.id, assetId: asset.id},
    {kind: 'case', value: revised},
    {kind: 'asset', value: {
      ...asset, version: asset.version + 1, status: passed && !asset.withdrawal ? 'available' : 'maintenance',
      caseId: undefined, inspectedAt: cx.now, inspectionNote: note,
      availableSince: passed && !asset.withdrawal ? cx.now : undefined,
    }},
  );
}

export function cancelCase(view: View, cx: CommandContext, row: JsonObject): Pending {
  assertRole(cx.actor, 'intake', 'supervisor');
  const item = caseVersion(view, cx, row);
  requireCase(item, 'open', 'assessed');
  const reason = text(row, 'reason', 500);
  const revised: CaseRecord = {
    ...item, version: item.version + 1, status: 'cancelled', closedAt: cx.now, closeReason: reason,
  };
  return done(cx, 'case-cancelled', revised, {caseId: item.id, reason}, {kind: 'case', value: revised});
}

const closureCommands = {
  declareClosure,
  openClosure: declareClosure,
  createClosure: declareClosure,
  addClosure: declareClosure,
  recordClosure: declareClosure,
  registerClosure: declareClosure,
  declareStationClosure: declareClosure,
  closeStation: declareClosure,
  stationClosure: declareClosure,
  addStationClosure: declareClosure,
  recordClosureInterval: declareClosure,
  extendClosure,
  extendClosureInterval: extendClosure,
  prolongClosure: extendClosure,
  setReachability,
  updateReachability: setReachability,
  registerReachability: setReachability,
  setAvailability: setReachability,
  registerAvailability: setReachability,
  joinWaitlist,
  registerWaitlist: joinWaitlist,
  addWaitlist: joinWaitlist,
  enrollWaitlist: joinWaitlist,
  joinWaitingList: joinWaitlist,
  addWaiting: joinWaitlist,
  addWaitlistFamily: joinWaitlist,
  backfillWaitlist,
  runBackfill: backfillWaitlist,
  processWaitlist: backfillWaitlist,
  matchWaitlist: backfillWaitlist,
  backfill: backfillWaitlist,
  fillWaitlist: backfillWaitlist,
  backfillSlots: backfillWaitlist,
  allocateWaitlist: backfillWaitlist,
  runBackfillMatch: backfillWaitlist,
  offerReschedule,
  proposeReschedule: offerReschedule,
  createRescheduleOffer: offerReschedule,
  issueRescheduleOffer: offerReschedule,
  rescheduleOffer: offerReschedule,
  offerAlternative: offerReschedule,
  arrangeReschedule: offerReschedule,
  scheduleReschedule: offerReschedule,
  offerBackfill,
  proposeBackfill: offerBackfill,
  createBackfillOffer: offerBackfill,
  offerWaitlist: offerBackfill,
  respondOffer,
  replyOffer: respondOffer,
  answerOffer: respondOffer,
  respondToOffer: respondOffer,
  handleOffer: respondOffer,
  acceptOffer,
  acceptReschedule: acceptOffer,
  acceptBackfill: acceptOffer,
  confirmOffer: acceptOffer,
  acceptRescheduleOffer: acceptOffer,
  rejectOffer,
  rejectReschedule: rejectOffer,
  rejectBackfill: rejectOffer,
  declineOffer: rejectOffer,
  rejectRescheduleOffer: rejectOffer,
  expireOffer,
  expireRescheduleOffer: expireOffer,
  expireOfferReply: expireOffer,
  expireOfferDeadline: expireOffer,
  sweepDueOffers,
  expirePendingOffers: sweepDueOffers,
  sweepOffers: sweepDueOffers,
  closeExpiredOffers: sweepDueOffers,
} as const;

export const commands = {
  openCase, assess, registerAsset, inspect, sendToInspection, retire, addSlot, cancelSlot,
  reserve, release, fit, handover, acceptReturn, clearReturn, cancelCase,
  correctCase, expire, withdrawAsset, clearWithdrawal, redirect, cancelFitting,
  ...closureCommands,
};

export type Command = keyof typeof commands;

export function execute(store: JournalStore, actor: Actor, now: string, command: string, input: unknown): Result {
  if (!Object.hasOwn(commands, command)) {
    return fail('unknown_command', 'Unknown station command', 404);
  }
  const {requestId, ...row} = object(input);
  const id = key({requestId}, 'requestId');
  const cx = {actor, now};
  return store.execute(actor, id, command, row, view => commands[command as Command](view, cx, row));
}
