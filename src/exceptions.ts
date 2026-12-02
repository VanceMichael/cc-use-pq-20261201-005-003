import type {Asset, Audit, CaseRecord, Change, CommandContext, EventMeta, JsonObject, Slot} from './contracts.js';
import {assertFuture, assertRole, assertVersion, choice, fail, instant, integer, key, present, text} from './contracts.js';
import {assetAt, caseAt, slotAt} from './state.js';
import type {Pending, View} from './state.js';
import {closureCovering, effectsForAssetWithdrawal, expireCasePendingOffer} from './closure.js';

function current<T extends {version: number}>(item: T, row: JsonObject, field: string): T {
  assertVersion(item, integer(row, field, 1, Number.MAX_SAFE_INTEGER));
  return item;
}

function result(
  cx: CommandContext,
  action: string,
  item: {id: string; version: number; status: string},
  metadata: EventMeta,
  changes: Change[],
): Pending {
  return {
    result: {id: item.id, version: item.version, status: item.status},
    changes,
    audits: [{action, actor: cx.actor.id, at: cx.now, station: cx.actor.station, metadata}],
  };
}

function appointmentAfterRelease(slot: Slot, at: string, view?: View): Slot {
  const covered = view ? closureCovering(view, slot.station, slot.startsAt, slot.endsAt) : undefined;
  const unusable = at >= slot.startsAt || slot.closureId !== undefined || covered !== undefined;
  return {
    ...slot, version: slot.version + 1, status: unusable ? 'cancelled' : 'available',
    caseId: undefined,
  };
}

function releaseRecords(view: View, item: CaseRecord, cx: CommandContext): Change[] {
  const hold = present(item.hold, 'Allocation');
  const asset = assetAt(view, hold.assetId, cx.actor);
  const slot = slotAt(view, hold.slotId, cx.actor);
  return [
    {kind: 'asset', value: {...asset, version: asset.version + 1, status: 'available', caseId: undefined}},
    {kind: 'slot', value: appointmentAfterRelease(slot, cx.now, view)},
  ];
}

export function expire(view: View, cx: CommandContext, row: JsonObject): Pending {
  assertRole(cx.actor, 'intake', 'supervisor');
  const item = current(caseAt(view, key(row, 'caseId'), cx.actor), row, 'caseVersion');
  if (item.pendingOfferId) {
    // Closure reschedule / backfill offers have their own reply deadline.
    return expireCasePendingOffer(view, cx, item);
  }
  const hold = item.hold;
  if (item.status !== 'reserved' || !hold || cx.now < hold.expiresAt) {
    return fail('expiry_not_due', 'The applicant can still use this reservation');
  }
  if (item.closureId) {
    return fail('closure_reschedule_pending', 'This appointment is handled by the closure reschedule workflow');
  }
  const revised: CaseRecord = {
    ...item, version: item.version + 1, status: 'assessed', hold: undefined,
  };
  return result(cx, 'appointment-expired', revised, {
    caseId: item.id, assetId: hold.assetId, slotId: hold.slotId, reason: 'arrival-window-elapsed',
  }, [
    ...releaseRecords(view, item, cx),
    {kind: 'case', value: revised},
  ]);
}

export function correctCase(view: View, cx: CommandContext, row: JsonObject): Pending {
  assertRole(cx.actor, 'intake', 'supervisor');
  const item = current(caseAt(view, key(row, 'caseId'), cx.actor), row, 'caseVersion');
  if (!['open', 'assessed', 'reserved'].includes(item.status)) {
    return fail('case_state', 'Time and contact corrections must precede the fitting');
  }
  const reason = text(row, 'reason', 500);
  const targetAt = instant(row, 'targetAt');
  const priority = choice(row, 'priority', ['routine', 'urgent']);
  const contactChannel = text(row, 'contactChannel');
  assertFuture(targetAt, cx.now, 'Target date');
  const old = item.hold;
  const scheduled = old ? slotAt(view, old.slotId, cx.actor) : undefined;
  const release = Boolean(scheduled && scheduled.endsAt > targetAt);
  if (targetAt === item.targetAt && priority === item.priority && contactChannel === item.applicant.contactChannel) {
    return fail('unchanged_case', 'At least one intake field must change', 422);
  }
  const revised: CaseRecord = {
    ...item,
    applicant: {...item.applicant, contactChannel},
    priority,
    targetAt,
    status: release ? 'assessed' : item.status,
    hold: release ? undefined : old,
    version: item.version + 1,
  };
  const changes: Change[] = [{kind: 'case', value: revised}];
  if (release) {
    changes.push(...releaseRecords(view, item, cx));
  }
  return result(cx, release ? 'intake-corrected-allocation-released' : 'intake-corrected', revised, {
    caseId: item.id, assetId: release ? old?.assetId : undefined,
    slotId: release ? old?.slotId : undefined, reason,
  }, changes);
}

export function withdrawAsset(view: View, cx: CommandContext, row: JsonObject): Pending {
  assertRole(cx.actor, 'supervisor');
  const item = current(assetAt(view, key(row, 'assetId'), cx.actor), row, 'assetVersion');
  if (item.status === 'retired' || item.withdrawal) {
    return fail('asset_state', 'Only an active asset can be newly withdrawn');
  }
  const withdrawal = {
    code: key(row, 'notice'),
    note: text(row, 'reason', 500),
    issuedAt: cx.now,
    requestedBy: cx.actor.id,
  };
  const attached = item.caseId ? caseAt(view, item.caseId, cx.actor) : undefined;
  const changes: Change[] = [];
  const audits: Audit[] = [];

  // Void any pending offer that promised this asset. For a closure family whose
  // case still holds the asset as its original allocation, the detachment
  // revision below clears the offer pointer; otherwise the offer settlement
  // emits the case and waitlist updates itself.
  const offerEffects = effectsForAssetWithdrawal(view, cx, item.id, withdrawal.code);
  changes.push(...offerEffects.changes);
  audits.push(...offerEffects.audits);

  let status: Asset['status'] = 'maintenance';
  let caseId: string | undefined;
  if (attached && (attached.status === 'on-loan' || attached.status === 'returning')) {
    // A loan already in custody keeps its link while the notice is open.
    status = item.status;
    caseId = attached.id;
  } else if (attached && attached.hold?.assetId === item.id) {
    const hold = present(attached.hold, 'Allocation');
    const slot = slotAt(view, hold.slotId, cx.actor);
    const closureFamily = Boolean(attached.closureId);
    const preservedOrder = attached.orderSeq ?? attached.preservedOrder;
    const detached: CaseRecord = {
      ...attached,
      version: attached.version + 1,
      status: 'assessed',
      hold: undefined,
      fitting: undefined,
      pendingOfferId: undefined,
      ...(closureFamily
        ? {closureId: attached.closureId, orderSeq: attached.orderSeq, preservedOrder}
        : {}),
    };
    changes.push({kind: 'case', value: detached});
    if (slot.status === 'held') {
      changes.push({kind: 'slot', value: appointmentAfterRelease(slot, cx.now, view)});
    }
  } else if (attached && attached.status === 'fitting' && attached.fitting) {
    // A recorded but undelivered fitting keeps its evidence; the allocation is
    // undone and the appointment slot stays consumed (used).
    changes.push({kind: 'case', value: {
      ...attached, version: attached.version + 1, status: 'assessed',
      hold: undefined, fitting: undefined, pendingOfferId: undefined,
    }});
  }

  const revised: Asset = {
    ...item, version: item.version + 1, status, withdrawal, caseId, availableSince: undefined,
  };
  changes.push({kind: 'asset', value: revised});
  const mainAudit: Audit = {
    action: 'asset-withdrawn', actor: cx.actor.id, at: cx.now, station: cx.actor.station,
    metadata: {
      caseId: attached?.id, assetId: item.id, slotId: attached?.hold?.slotId, reason: withdrawal.code,
    },
  };
  return {
    result: {id: revised.id, version: revised.version, status: revised.status},
    changes,
    audits: [...audits, mainAudit],
  };
}

export function clearWithdrawal(view: View, cx: CommandContext, row: JsonObject): Pending {
  assertRole(cx.actor, 'supervisor');
  const item = current(assetAt(view, key(row, 'assetId'), cx.actor), row, 'assetVersion');
  if (item.status !== 'maintenance' || !item.withdrawal || item.caseId) {
    return fail('asset_state', 'The withdrawn asset must be back at the station before clearance');
  }
  if (key(row, 'notice') !== item.withdrawal.code) {
    return fail('withdrawal_mismatch', 'The clearance must refer to the open withdrawal notice');
  }
  const reason = text(row, 'reason', 500);
  const revised: Asset = {
    ...item, version: item.version + 1, status: 'inspection', withdrawal: undefined,
  };
  return result(cx, 'withdrawal-cleared', revised, {assetId: item.id, reason}, [{kind: 'asset', value: revised}]);
}

export function redirect(view: View, cx: CommandContext, row: JsonObject): Pending {
  assertRole(cx.actor, 'supervisor');
  const item = current(caseAt(view, key(row, 'caseId'), cx.actor), row, 'caseVersion');
  if (!['open', 'assessed', 'reserved'].includes(item.status)) {
    return fail('case_state', 'A case can only be redirected before a fitting');
  }
  const newStation = key(row, 'station');
  const hasStaff = [...view.slots.values()].some(slot =>
    slot.station === newStation && slot.kinds.includes(item.requestedKind) &&
    slot.status === 'available' && slot.startsAt > cx.now && slot.endsAt <= item.targetAt,
  );
  if (newStation === item.station || !hasStaff) {
    return fail('redirect_unavailable', 'Choose a different station with a suitable future appointment');
  }
  const duplicate = [...view.cases.values()].some(other =>
    other.station === newStation && other.applicant.reference === item.applicant.reference &&
    other.requestedKind === item.requestedKind && !['closed', 'cancelled'].includes(other.status),
  );
  if (duplicate) {
    return fail('open_case_exists', 'Destination already serves this applicant for this equipment');
  }
  const reason = text(row, 'reason', 500);
  const revised: CaseRecord = {
    ...item, version: item.version + 1, station: newStation,
    status: 'open', assessment: undefined, hold: undefined, fitting: undefined,
  };
  const changes: Change[] = [{kind: 'case', value: revised}];
  if (item.hold) {
    changes.push(...releaseRecords(view, item, cx));
  }
  const pending = result(cx, 'case-redirected', revised, {
    caseId: item.id, assetId: item.hold?.assetId, slotId: item.hold?.slotId, reason,
  }, changes);
  return {
    ...pending,
    audits: [...pending.audits, {
      action: 'redirected-case-received', actor: cx.actor.id,
      station: newStation, at: cx.now, metadata: {caseId: item.id, reason},
    }],
  };
}

export function cancelFitting(view: View, cx: CommandContext, row: JsonObject): Pending {
  assertRole(cx.actor, 'assessor', 'supervisor');
  const item = current(caseAt(view, key(row, 'caseId'), cx.actor), row, 'caseVersion');
  if (item.status !== 'fitting' || !item.hold || !item.fitting) {
    return fail('case_state', 'Only a completed fitting awaiting delivery can be cancelled');
  }
  if (cx.actor.role === 'assessor' && cx.actor.id !== item.fitting.assessor) {
    return fail('forbidden', 'Only the specialist who recorded the fitting can cancel it', 403);
  }
  const asset = assetAt(view, item.hold.assetId, cx.actor);
  const reason = text(row, 'reason', 500);
  const revised: CaseRecord = {
    ...item, version: item.version + 1, status: 'assessed', hold: undefined, fitting: undefined,
  };
  return result(cx, 'fitting-cancelled', revised, {caseId: item.id, assetId: asset.id, reason}, [
    {kind: 'case', value: revised},
    {kind: 'asset', value: {
      ...asset, version: asset.version + 1, status: 'inspection', availableSince: undefined, caseId: undefined,
    }},
  ]);
}
