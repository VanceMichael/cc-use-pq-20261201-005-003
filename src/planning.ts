import type {Actor, Asset, CaseRecord, EquipmentKind, Slot} from './contracts.js';
import {assertRole, fail} from './contracts.js';
import {mismatch} from './station.js';
import {closureCovering} from './closure.js';
import type {View} from './state.js';
import {caseAt} from './state.js';

const natural = new Intl.Collator('en', {numeric: true});

export interface Candidate {
  readonly assetId: string;
  readonly assetVersion: number;
  readonly slotId: string;
  readonly slotVersion: number;
  readonly startsAt: string;
  readonly endsAt: string;
  readonly specialist: string;
  readonly spareWidthMm: number;
}

export interface PlanningResult {
  readonly asOf: string;
  readonly sequence: number;
  readonly caseId: string;
  readonly caseVersion: number;
  readonly assessmentRevision: number;
  readonly candidates: readonly Candidate[];
  readonly assetIssues: Readonly<Record<string, number>>;
  readonly appointmentIssues: Readonly<Record<string, number>>;
  readonly truncated: boolean;
}

function countIssue(issues: Map<string, number>, issue: string): void {
  issues.set(issue, (issues.get(issue) ?? 0) + 1);
}

function compareAssets(left: Asset, right: Asset): number {
  return left.widthMm - right.widthMm ||
    (left.availableSince ?? '').localeCompare(right.availableSince ?? '') ||
    natural.compare(left.id, right.id);
}

function compareSlots(left: Slot, right: Slot): number {
  return left.startsAt.localeCompare(right.startsAt) ||
    left.endsAt.localeCompare(right.endsAt) ||
    natural.compare(left.specialist, right.specialist) ||
    natural.compare(left.id, right.id);
}

function countSort(issues: Map<string, number>): Readonly<Record<string, number>> {
  return Object.fromEntries([...issues.entries()].sort(([a], [b]) => natural.compare(a, b)));
}

export function candidatePlans(view: View, actor: Actor, id: string, at: string, maximum: number): PlanningResult {
  assertRole(actor, 'intake', 'assessor', 'supervisor');
  const item = caseAt(view, id, actor);
  const assessment = item.assessment;
  if (item.status !== 'assessed' || !assessment) {
    return fail('case_state', 'Candidates need a current assessment and no allocation');
  }
  if (!Number.isSafeInteger(maximum) || maximum < 1 || maximum > 100) {
    return fail('invalid_limit', 'Plan limit must be between 1 and 100', 400);
  }

  const assets: Asset[] = [];
  const slots: Slot[] = [];
  const assetIssues = new Map<string, number>();
  const appointmentIssues = new Map<string, number>();
  for (const asset of view.assets.values()) {
    if (asset.station !== actor.station || asset.kind !== assessment.kind) {
      continue;
    }
    if (asset.status !== 'available') {
      countIssue(assetIssues, asset.status);
      continue;
    }
    const reasons = mismatch(asset, assessment);
    if (reasons.length) {
      for (const reason of reasons) {
        countIssue(assetIssues, reason);
      }
      continue;
    }
    assets.push(asset);
  }
  for (const slot of view.slots.values()) {
    if (slot.station !== actor.station) {
      continue;
    }
    if (slot.status !== 'available') {
      countIssue(appointmentIssues, slot.status);
    } else if (slot.startsAt <= at) {
      countIssue(appointmentIssues, 'already-started');
    } else if (closureCovering(view, slot.station, slot.startsAt, slot.endsAt)) {
      countIssue(appointmentIssues, 'closure');
    } else if (slot.endsAt > item.targetAt) {
      countIssue(appointmentIssues, 'after-target');
    } else if (!slot.kinds.includes(assessment.kind)) {
      countIssue(appointmentIssues, 'different-kind');
    } else {
      slots.push(slot);
    }
  }
  assets.sort(compareAssets);
  slots.sort(compareSlots);
  const plans: Candidate[] = [];
  outer: for (const slot of slots) {
    for (const asset of assets) {
      if (plans.length >= maximum) {
        break outer;
      }
      plans.push({
        assetId: asset.id,
        assetVersion: asset.version,
        slotId: slot.id,
        slotVersion: slot.version,
        startsAt: slot.startsAt,
        endsAt: slot.endsAt,
        specialist: slot.specialist,
        spareWidthMm: asset.widthMm - assessment.minWidthMm,
      });
    }
  }
  return {
    asOf: at, sequence: view.sequence, caseId: item.id, caseVersion: item.version,
    assessmentRevision: assessment.revision, candidates: plans,
    assetIssues: countSort(assetIssues), appointmentIssues: countSort(appointmentIssues),
    truncated: assets.length * slots.length > maximum,
  };
}

export interface WorkCard {
  readonly id: string;
  readonly status: CaseRecord['status'];
  readonly priority: CaseRecord['priority'];
  readonly kind: EquipmentKind;
  readonly targetAt: string;
  readonly openedAt: string;
  readonly version: number;
  readonly nextAction: string;
  readonly deadline: string;
  readonly overdue: boolean;
  readonly closureId?: string;
  readonly offerId?: string;
  readonly offerDeadlineAt?: string;
}

function workCard(item: CaseRecord, at: string, offerDeadlineAt?: string): WorkCard {
  const status = item.status;
  let deadline = item.targetAt;
  let nextAction: string;
  if (item.closureId && status === 'reserved') {
    nextAction = item.pendingOfferId ? 'closure-offer-awaiting-reply' : 'arrange-closure-reschedule';
    if (offerDeadlineAt) {
      deadline = offerDeadlineAt;
    } else if (item.hold) {
      deadline = item.hold.expiresAt;
    }
  } else {
    switch (status) {
      case 'open':
        nextAction = 'assess';
        break;
      case 'assessed':
        nextAction = 'find-equipment-and-appointment';
        break;
      case 'reserved':
        nextAction = 'record-fitting-or-release';
        deadline = item.hold?.expiresAt ?? deadline;
        break;
      case 'fitting':
        nextAction = 'record-handover';
        break;
      case 'on-loan':
        nextAction = 'receive-equipment';
        deadline = item.handover?.dueAt ?? deadline;
        break;
      case 'returning':
        nextAction = 'check-return';
        break;
      default:
        nextAction = 'none';
    }
  }
  return {
    id: item.id, status, priority: item.priority, targetAt: item.targetAt,
    kind: item.requestedKind, openedAt: item.openedAt, version: item.version,
    nextAction, deadline, overdue: nextAction !== 'none' && deadline <= at,
    ...(item.closureId ? {closureId: item.closureId} : {}),
    ...(item.pendingOfferId ? {offerId: item.pendingOfferId} : {}),
    ...(offerDeadlineAt ? {offerDeadlineAt} : {}),
  };
}

const byRole: Readonly<Record<Actor['role'], readonly CaseRecord['status'][]>> = {
  assessor: ['open', 'reserved'],
  intake: ['open', 'assessed', 'reserved'],
  dispatch: ['fitting', 'on-loan'],
  stock: ['returning'],
  supervisor: ['open', 'assessed', 'reserved', 'fitting', 'on-loan', 'returning'],
};

export function workQueue(view: View, actor: Actor, at: string): WorkCard[] {
  const statuses = byRole[actor.role];
  return [...view.cases.values()]
    .filter(item => item.station === actor.station && statuses.includes(item.status))
    .map(item => {
      const offer = item.pendingOfferId ? view.offers.get(item.pendingOfferId) : undefined;
      return workCard(item, at, offer?.status === 'pending' ? offer.deadlineAt : undefined);
    })
    .sort((left, right) =>
      Number(right.overdue) - Number(left.overdue) ||
      Number(right.priority === 'urgent') - Number(left.priority === 'urgent') ||
      left.deadline.localeCompare(right.deadline) ||
      left.openedAt.localeCompare(right.openedAt) ||
      natural.compare(left.id, right.id));
}

export function caseDetail(view: View, actor: Actor, id: string, at: string) {
  const item = caseAt(view, id, actor);
  const {reference, contactChannel, district} = item.applicant;
  const contact = actor.role === 'intake' || actor.role === 'dispatch' || actor.role === 'supervisor';
  const activeOffer = item.pendingOfferId ? view.offers.get(item.pendingOfferId) : undefined;
  return {
    ...workCard(item, at, activeOffer?.status === 'pending' ? activeOffer.deadlineAt : undefined),
    applicant: contact ? {reference, contactChannel, district} : {reference, district},
    assessment: item.assessment,
    hold: item.hold,
    fitting: item.fitting,
    handover: item.handover,
    returnReceipt: item.returnReceipt,
    closedAt: item.closedAt,
    closeReason: item.closeReason,
    reachableWindows: item.reachableWindows ?? [],
    closureId: item.closureId,
    orderSeq: item.orderSeq,
    preservedOrder: item.preservedOrder,
    pendingOfferId: item.pendingOfferId,
    activeOffer: activeOffer ?? undefined,
    settlement: item.settlement,
  };
}

export function stationInventory(view: View, actor: Actor) {
  assertRole(actor, 'stock', 'supervisor', 'intake');
  return [...view.assets.values()]
    .filter(item => item.station === actor.station)
    .sort((left, right) => left.kind.localeCompare(right.kind) || natural.compare(left.id, right.id))
    .map(item => ({
      id: item.id, serial: item.serial, kind: item.kind, status: item.status,
      version: item.version, widthMm: item.widthMm, loadKg: item.loadKg,
      features: item.features, inspectedAt: item.inspectedAt,
      availableSince: item.availableSince, caseId: item.caseId,
      withdrawal: item.withdrawal,
    }));
}

export function stationCalendar(view: View, actor: Actor, from: string, until: string) {
  if (until <= from || Date.parse(until) - Date.parse(from) > 31 * 24 * 60 * 60_000) {
    return fail('invalid_interval', 'Calendar interval must span at most 31 days', 422);
  }
  return [...view.slots.values()]
    .filter(item => item.station === actor.station && item.startsAt < until && item.endsAt > from)
    .filter(item => actor.role !== 'assessor' || item.specialist === actor.id)
    .sort(compareSlots)
    .map(item => ({
      id: item.id, startsAt: item.startsAt, endsAt: item.endsAt, specialist: item.specialist,
      kinds: item.kinds, status: item.status, caseId: item.caseId, version: item.version,
      offerId: item.offerId, closureId: item.closureId,
    }));
}

export function caseHistory(view: View, actor: Actor, id: string) {
  assertRole(actor, 'supervisor', 'intake');
  caseAt(view, id, actor);
  return view.audits.filter(event => event.station === actor.station && event.metadata.caseId === id);
}
