import type {Actor, Asset, Audit, CaseRecord, EquipmentKind, Slot} from './contracts.js';
import {assertRole, equipmentKinds, fail} from './contracts.js';
import {candidatePlans} from './planning.js';
import type {TraceEntry, View} from './state.js';

export interface Range {
  readonly from: string;
  readonly until: string;
}

const compareId = (a: {id: string}, b: {id: string}) => a.id.localeCompare(b.id, 'en');

function validateRange(range: Range): void {
  const days = (Date.parse(range.until) - Date.parse(range.from)) / 86_400_000;
  if (!Number.isFinite(days) || days <= 0 || days > 366) {
    fail('invalid_interval', 'Report interval must be positive and at most 366 days', 422);
  }
}

function during(stamp: string | undefined, range: Range): boolean {
  return typeof stamp === 'string' && range.from <= stamp && stamp < range.until;
}

function active(item: CaseRecord): boolean {
  return item.status !== 'closed' && item.status !== 'cancelled';
}

interface KindTotals {
  readonly kind: EquipmentKind;
  opened: number;
  completedFitting: number;
  satisfactoryFitting: number;
  handedOver: number;
  handedOverLate: number;
  returned: number;
  closed: number;
  redirectedIn: number;
  redirectedOut: number;
  active: number;
  overdue: number;
}

function newKind(kind: EquipmentKind): KindTotals {
  return {
    kind, opened: 0, completedFitting: 0, satisfactoryFitting: 0, handedOver: 0,
    handedOverLate: 0, returned: 0, closed: 0, redirectedIn: 0, redirectedOut: 0,
    active: 0, overdue: 0,
  };
}

function byAction(rows: readonly TraceEntry[]): Map<string, number> {
  const totals = new Map<string, number>();
  for (const row of rows) {
    totals.set(row.action, (totals.get(row.action) ?? 0) + 1);
  }
  return totals;
}

function countableActivity(
  counts: KindTotals,
  action: string,
  late: boolean,
  satisfactory: boolean,
): void {
  switch (action) {
    case 'case-opened':
      counts.opened += 1;
      break;
    case 'fitting-registered':
      counts.completedFitting += 1;
      counts.satisfactoryFitting += Number(satisfactory);
      break;
    case 'equipment-handed-over':
      counts.handedOver += 1;
      counts.handedOverLate += Number(late);
      break;
    case 'equipment-returned':
      counts.returned += 1;
      break;
    case 'return-cleared':
    case 'case-cancelled':
      counts.closed += 1;
      break;
    case 'case-redirected':
      counts.redirectedOut += 1;
      break;
    case 'redirected-case-received':
      counts.redirectedIn += 1;
      break;
  }
}

export function stationActivity(
  view: View,
  actor: Actor,
  range: Range,
  getSnapshot: (sequence: number) => View,
) {
  assertRole(actor, 'supervisor');
  validateRange(range);
  const relevant = view.audits.filter(event => event.station === actor.station && during(event.at, range));
  const totals = new Map(equipmentKinds.map(kind => [kind, newKind(kind)]));
  for (const event of relevant) {
    const id = event.metadata.caseId;
    if (!id || ![
      'case-opened', 'fitting-registered', 'equipment-handed-over', 'equipment-returned',
      'return-cleared', 'case-cancelled', 'case-redirected', 'redirected-case-received',
    ].includes(event.action)) {
      continue;
    }
    const item = getSnapshot(event.sequence).cases.get(id);
    if (!item) {
      throw new Error('Case audit cannot be matched to its committed record');
    }
    const row = totals.get(item.requestedKind);
    if (!row) {
      throw new Error('Case has an unknown equipment kind');
    }
    countableActivity(row, event.action, Boolean(item.handover && item.handover.at > item.targetAt),
      item.fitting?.satisfactory === true);
  }
  for (const item of view.cases.values()) {
    if (item.station !== actor.station || !active(item)) {
      continue;
    }
    const row = totals.get(item.requestedKind);
    if (!row) {
      throw new Error('Case has an unknown equipment kind');
    }
    row.active += 1;
    row.overdue += Number(item.targetAt < range.until && !item.handover);
  }
  return {
    station: actor.station,
    eventRange: range,
    currentAtSequence: view.sequence,
    kinds: [...totals.values()],
    actions: Object.fromEntries([...byAction(relevant)].sort(([a], [b]) => a.localeCompare(b))),
  };
}

interface InspectionTask {
  readonly id: string;
  readonly serial: string;
  readonly caseId?: string;
  readonly reason: string;
  readonly availableAt?: string;
}

function inspectionTask(item: Asset): InspectionTask | undefined {
  if (item.withdrawal) {
    return {id: item.id, serial: item.serial, caseId: item.caseId,
      reason: item.caseId ? 'withdrawn-awaiting-return' : 'withdrawn-awaiting-clearance'};
  }
  if (item.status === 'inspection') {
    return {id: item.id, serial: item.serial, caseId: item.caseId,
      reason: item.caseId ? 'inspect-return' : 'inspect-stock'};
  }
  if (item.status === 'maintenance') {
    return {id: item.id, serial: item.serial, reason: 'check-maintenance'};
  }
  return undefined;
}

function expiredReservations(cases: readonly CaseRecord[], at: string) {
  return cases.flatMap(item => {
    const hold = item.hold;
    if (item.status !== 'reserved' || !hold || hold.expiresAt > at || item.closureId) {
      return [];
    }
    return [{
      id: item.id, version: item.version, assetId: hold.assetId, slotId: hold.slotId, deadline: hold.expiresAt,
    }];
  }).sort((a, b) => a.deadline.localeCompare(b.deadline) || compareId(a, b));
}

function lateLoans(cases: readonly CaseRecord[], at: string) {
  return cases.flatMap(item => {
    if (item.status !== 'on-loan' || !item.handover || item.handover.dueAt > at) {
      return [];
    }
    return [{id: item.id, dueAt: item.handover.dueAt, assetId: item.hold?.assetId}];
  }).sort((a, b) => a.dueAt.localeCompare(b.dueAt) || compareId(a, b));
}

function unusedSessions(slots: readonly Slot[], at: string) {
  return slots.filter(slot => slot.status === 'available' && slot.endsAt <= at)
    .sort((a, b) => a.endsAt.localeCompare(b.endsAt) || compareId(a, b))
    .map(({id, endsAt, specialist}) => ({id, endsAt, specialist}));
}

export function exceptionDesk(view: View, actor: Actor, at: string) {
  assertRole(actor, 'supervisor', 'stock', 'intake', 'dispatch');
  const cases = [...view.cases.values()].filter(item => item.station === actor.station);
  const assets = [...view.assets.values()].filter(item => item.station === actor.station);
  const slots = [...view.slots.values()].filter(item => item.station === actor.station);
  const dueOffers = actor.role === 'supervisor' || actor.role === 'intake'
    ? [...view.offers.values()]
      .filter(offer => offer.station === actor.station && offer.status === 'pending' && offer.deadlineAt <= at)
      .sort((a, b) => a.deadlineAt.localeCompare(b.deadlineAt) || compareId(a, b))
      .map(offer => ({id: offer.id, kind: offer.kind, caseId: offer.caseId, deadline: offer.deadlineAt, slotId: offer.slotId, assetId: offer.assetId}))
    : [];
  return {
    at,
    sequence: view.sequence,
    expiredReservations: actor.role === 'supervisor' || actor.role === 'intake'
      ? expiredReservations(cases, at) : [],
    dueOffers,
    lateLoans: actor.role === 'supervisor' || actor.role === 'dispatch' ? lateLoans(cases, at) : [],
    unusedAppointments: actor.role === 'supervisor' || actor.role === 'intake'
      ? unusedSessions(slots, at) : [],
    inspectionTasks: actor.role === 'supervisor' || actor.role === 'stock'
      ? assets.sort(compareId).flatMap(asset => {
          const task = inspectionTask(asset);
          return task ? [task] : [];
        }) : [],
  };
}

function quote(value: string | number | undefined): string {
  const text = String(value ?? '');
  const guarded = /^[=+@-]/.test(text) ? "'" + text : text;
  return '"' + guarded.replaceAll('"', '""') + '"';
}

function csv(headers: readonly string[], rows: readonly (readonly (string | number | undefined)[])[]): string {
  return [headers, ...rows].map(row => row.map(quote).join(',')).join('\r\n') + '\r\n';
}

export function allocationWorklist(view: View, actor: Actor, at: string): string {
  assertRole(actor, 'supervisor', 'intake');
  const candidates = [...view.cases.values()]
    .filter(item => item.station === actor.station && item.status === 'assessed')
    .sort((a, b) => Number(b.priority === 'urgent') - Number(a.priority === 'urgent') ||
      a.targetAt.localeCompare(b.targetAt) || compareId(a, b));
  return csv(
    ['case', 'category', 'priority', 'target', 'candidate asset', 'candidate appointment', 'position', 'reason'],
    candidates.map((item, index) => {
      const plans = candidatePlans(view, actor, item.id, at, 1);
      const pick = plans.candidates[0];
      const noCandidate = !pick
        ? Object.keys(plans.assetIssues).length
          ? 'Review stock availability and measurements'
          : 'Review compatible future appointments and stock'
        : undefined;
      return [item.id, item.requestedKind, item.priority, item.targetAt, pick?.assetId, pick?.slotId, index + 1, noCandidate];
    }),
  );
}

export function assetHistory(view: View, actor: Actor, id: string): Audit[] {
  assertRole(actor, 'supervisor', 'stock');
  const asset = view.assets.get(id);
  if (!asset || asset.station !== actor.station) {
    fail('not_found', 'Asset does not exist at this station', 404);
  }
  return view.audits.filter(event => event.station === actor.station && event.metadata.assetId === id);
}
