import type {Actor, Asset, CaseRecord, Slot} from './contracts.js';
import {assertRole, fail} from './contracts.js';
import type {View} from './state.js';
import {mismatch} from './station.js';
import {slotInClosure} from './closure.js';

export interface AppointmentCandidate {
  readonly caseId: string;
  readonly caseVersion: number;
  readonly slotId: string;
  readonly slotVersion: number;
  readonly assetId: string;
  readonly assetVersion: number;
  readonly at: string;
}

function caseOrder(a: CaseRecord, b: CaseRecord): number {
  return Number(b.priority === 'urgent') - Number(a.priority === 'urgent') ||
    a.targetAt.localeCompare(b.targetAt) ||
    a.openedAt.localeCompare(b.openedAt) ||
    a.id.localeCompare(b.id);
}

function slotOrder(a: Slot, b: Slot): number {
  return a.startsAt.localeCompare(b.startsAt) ||
    a.endsAt.localeCompare(b.endsAt) ||
    a.id.localeCompare(b.id);
}

function expense(asset: Asset, item: CaseRecord): number {
  const fit = item.assessment;
  if (!fit) {
    return Number.MAX_SAFE_INTEGER;
  }
  return asset.widthMm - fit.minWidthMm + (asset.loadKg - fit.loadKg) * 4 + asset.features.length;
}

function assetOrder(item: CaseRecord) {
  return (a: Asset, b: Asset): number =>
    expense(a, item) - expense(b, item) ||
    (a.availableSince ?? '').localeCompare(b.availableSince ?? '') ||
    a.id.localeCompare(b.id);
}

type AllocationFailure = 'no-compatible-asset' | 'no-appointment-before-target' | 'already-proposed';

interface Unallocated {
  readonly caseId: string;
  readonly caseVersion: number;
  readonly reason: AllocationFailure;
}

export interface Schedule {
  readonly sequence: number;
  readonly station: string;
  readonly evaluatedAt: string;
  readonly proposed: readonly AppointmentCandidate[];
  readonly waiting: readonly Unallocated[];
  readonly unassessed: number;
  readonly considered: number;
  readonly additionalWaiting: number;
}

function fitAssets(item: CaseRecord, assets: readonly Asset[]): Asset[] {
  const assessment = item.assessment;
  if (!assessment) {
    return [];
  }
  return assets.filter(asset => mismatch(asset, assessment).length === 0).sort(assetOrder(item));
}

function fitSlots(item: CaseRecord, slots: readonly Slot[]): Slot[] {
  return slots.filter(slot => slot.endsAt <= item.targetAt && slot.kinds.includes(item.requestedKind));
}

/**
 * Produces a priority-first preview. Each proposed asset and appointment is
 * exclusive within this preview. The preview has no effect on later writes.
 */
export function previewSchedule(view: View, actor: Actor, at: string, limit: number): Schedule {
  assertRole(actor, 'intake', 'supervisor');
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    return fail('invalid_limit', 'Schedule limit must be between 1 and 100', 400);
  }
  const station = actor.station;
  const inputs = [...view.cases.values()].filter(item => item.station === station);
  const assessed = inputs.filter(item => item.status === 'assessed' && item.assessment).sort(caseOrder);
  const available = [...view.assets.values()]
    .filter(item => item.station === station && item.status === 'available' && !item.withdrawal);
  const slots = [...view.slots.values()]
    .filter(item => item.station === station && item.status === 'available' && item.startsAt > at &&
      !slotInClosure(view, item))
    .sort(slotOrder);
  const plannedAssets = new Set<string>();
  const plannedSlots = new Set<string>();
  const proposed: AppointmentCandidate[] = [];
  const waiting: Unallocated[] = [];
  const batch = assessed.slice(0, limit);
  for (const item of batch) {
    const matches = fitAssets(item, available);
    const schedule = fitSlots(item, slots);
    const asset = matches.find(value => !plannedAssets.has(value.id));
    const slot = schedule.find(value => !plannedSlots.has(value.id));
    if (!asset || !slot) {
      const reason: AllocationFailure = !matches.length
        ? 'no-compatible-asset'
        : !schedule.length
          ? 'no-appointment-before-target'
          : 'already-proposed';
      waiting.push({caseId: item.id, caseVersion: item.version, reason});
      continue;
    }
    plannedAssets.add(asset.id);
    plannedSlots.add(slot.id);
    proposed.push({
      caseId: item.id,
      caseVersion: item.version,
      assetId: asset.id,
      assetVersion: asset.version,
      slotId: slot.id,
      slotVersion: slot.version,
      at: slot.startsAt,
    });
  }
  return {
    sequence: view.sequence,
    station,
    evaluatedAt: at,
    proposed,
    waiting,
    unassessed: inputs.filter(item => item.status === 'open').length,
    considered: batch.length,
    additionalWaiting: assessed.length - batch.length,
  };
}

interface InventoryBand {
  readonly kind: string;
  available: number;
  held: number;
  onLoan: number;
  inInspection: number;
  inMaintenance: number;
  unavailableByNotice: number;
}

function byStage(asset: Asset, row: InventoryBand): void {
  switch (asset.status) {
    case 'available':
      row.available += 1;
      break;
    case 'held':
      row.held += 1;
      break;
    case 'on-loan':
      row.onLoan += 1;
      break;
    case 'inspection':
      row.inInspection += 1;
      break;
    case 'maintenance':
      row.inMaintenance += 1;
      break;
  }
  if (asset.withdrawal) {
    row.unavailableByNotice += 1;
  }
}

export function inventoryCapacity(view: View, actor: Actor) {
  assertRole(actor, 'intake', 'stock', 'supervisor');
  const byKind = new Map<string, InventoryBand>();
  for (const asset of view.assets.values()) {
    if (asset.station !== actor.station || asset.status === 'retired') {
      continue;
    }
    let row = byKind.get(asset.kind);
    if (!row) {
      row = {
        kind: asset.kind, available: 0, held: 0, onLoan: 0, inInspection: 0,
        inMaintenance: 0, unavailableByNotice: 0,
      };
      byKind.set(asset.kind, row);
    }
    byStage(asset, row);
  }
  return {
    sequence: view.sequence,
    station: actor.station,
    byKind: [...byKind.values()].sort((a, b) => a.kind.localeCompare(b.kind)),
  };
}
