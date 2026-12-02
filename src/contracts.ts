export const equipmentKinds = ['walker', 'wheelchair', 'bathing-chair'] as const;
export const staffRoles = ['intake', 'assessor', 'stock', 'dispatch', 'supervisor'] as const;
export type EquipmentKind = typeof equipmentKinds[number];
export type StaffRole = typeof staffRoles[number];
export type CaseStatus =
  | 'open'
  | 'assessed'
  | 'reserved'
  | 'fitting'
  | 'on-loan'
  | 'returning'
  | 'closed'
  | 'cancelled';
export type AssetStatus =
  | 'available'
  | 'held'
  | 'on-loan'
  | 'inspection'
  | 'maintenance'
  | 'retired';
export type SlotStatus = 'available' | 'held' | 'used' | 'cancelled' | 'offered';

/**
 * A family-registered reachable interval. A proposed appointment is reachable
 * when the whole slot sits inside at least one registered window; an empty
 * list means the family has not restricted the time (staff confirmed by phone).
 */
export interface ReachWindow {
  readonly startsAt: string;
  readonly endsAt: string;
}

export interface ClosureExtension {
  readonly endsAt: string;
  readonly at: string;
  readonly by: string;
  readonly reason: string;
}

export interface ClosureRecord {
  readonly id: string;
  readonly station: string;
  readonly startsAt: string;
  readonly endsAt: string;
  readonly reason: string;
  readonly declaredBy: string;
  readonly declaredAt: string;
  readonly version: number;
  readonly extensions: readonly ClosureExtension[];
}

export type OfferKind = 'reschedule' | 'backfill';
export type OfferStatus = 'pending' | 'accepted' | 'rejected' | 'expired' | 'voided';
export type OfferResolution = 'rescheduled' | 'backfilled' | 'released' | 'expired' | 'voided';

/**
 * A time-bound promise of one asset plus one appointment slot. A pending offer
 * locks both resources so the same pair can never be promised to another
 * family. Reschedule offers keep the family's original asset (already held by
 * the case); backfill offers lock a previously free asset at issue time.
 */
export interface OfferRecord {
  readonly id: string;
  readonly station: string;
  readonly kind: OfferKind;
  readonly status: OfferStatus;
  readonly caseId: string;
  readonly waitlistId?: string;
  readonly closureId?: string;
  readonly assetId: string;
  readonly slotId: string;
  readonly assetVersion: number;
  readonly slotVersion: number;
  readonly assessmentRevision: number;
  /** Original booking order (reschedule) or waitlist registration order (backfill). */
  readonly orderRank: number;
  readonly deadlineAt: string;
  readonly createdAt: string;
  readonly createdBy: string;
  readonly respondedAt?: string;
  readonly decidedBy?: string;
  readonly resolution?: OfferResolution;
  readonly reason?: string;
  /** The closure-blocked appointment being replaced by a reschedule offer. */
  readonly originalSlotId?: string;
  readonly version: number;
}

export type WaitlistStatus = 'waiting' | 'offered' | 'fulfilled' | 'withdrawn';

export interface WaitlistEntry {
  readonly id: string;
  readonly station: string;
  readonly caseId: string;
  /** Monotonic registration order within the station. */
  readonly orderSeq: number;
  readonly registeredAt: string;
  readonly registeredBy: string;
  readonly windows: readonly ReachWindow[];
  readonly status: WaitlistStatus;
  readonly version: number;
  readonly offerId?: string;
  readonly lastOfferId?: string;
  readonly resolvedAt?: string;
  readonly resolution?: 'backfilled' | 'withdrawn';
  readonly note?: string;
}

export type SettlementType = 'original' | 'reschedule' | 'backfill';

export interface Settlement {
  readonly type: Exclude<SettlementType, 'original'>;
  readonly at: string;
  readonly offerId: string;
  readonly closureId?: string;
  readonly waitlistId?: string;
}

export interface Actor {
  readonly id: string;
  readonly role: StaffRole;
  readonly station: string;
}

export interface Applicant {
  readonly reference: string;
  readonly contactChannel: string;
  readonly district: string;
}

export interface FitProfile {
  readonly kind: EquipmentKind;
  readonly minWidthMm: number;
  readonly maxWidthMm: number;
  readonly loadKg: number;
  readonly requiredFeatures: readonly string[];
}

export interface Assessment extends FitProfile {
  readonly at: string;
  readonly assessor: string;
  readonly revision: number;
  readonly evidence: string;
}

export interface Hold {
  readonly assetId: string;
  readonly slotId: string;
  readonly assessmentRevision: number;
  readonly expiresAt: string;
  readonly madeAt: string;
}

export interface Fitting {
  readonly assessor: string;
  readonly at: string;
  readonly satisfactory: boolean;
  readonly evidence: string;
}

export interface Handover {
  readonly officer: string;
  readonly at: string;
  readonly dueAt: string;
  readonly receipt: string;
}

export interface ReturnReceipt {
  readonly at: string;
  readonly officer: string;
  readonly receipt: string;
  readonly condition: 'clear' | 'damaged' | 'unknown';
}

export interface Withdrawal {
  readonly code: string;
  readonly note: string;
  readonly issuedAt: string;
  readonly requestedBy: string;
}

export interface CaseRecord {
  readonly id: string;
  readonly applicant: Applicant;
  readonly station: string;
  readonly requestedKind: EquipmentKind;
  readonly openedAt: string;
  readonly targetAt: string;
  readonly priority: 'routine' | 'urgent';
  readonly status: CaseStatus;
  readonly version: number;
  readonly assessment?: Assessment;
  readonly hold?: Hold;
  readonly fitting?: Fitting;
  readonly handover?: Handover;
  readonly returnReceipt?: ReturnReceipt;
  readonly closedAt?: string;
  readonly closeReason?: string;
  /** Reachable time windows registered by the family. */
  readonly reachableWindows?: readonly ReachWindow[];
  /** Closure that currently blocks this case's original appointment. */
  readonly closureId?: string;
  /** Original appointment/booking order rank captured when closure hits. */
  readonly orderSeq?: number;
  /** Order retained after the original asset became unusable. */
  readonly preservedOrder?: number;
  /** The one pending reschedule/backfill offer for this case, if any. */
  readonly pendingOfferId?: string;
  /** How the current allocation was finally settled. */
  readonly settlement?: Settlement;
}

export interface Asset {
  readonly id: string;
  readonly station: string;
  readonly kind: EquipmentKind;
  readonly serial: string;
  readonly widthMm: number;
  readonly loadKg: number;
  readonly features: readonly string[];
  readonly version: number;
  readonly status: AssetStatus;
  readonly caseId?: string;
  readonly inspectedAt?: string;
  readonly inspectionNote?: string;
  readonly availableSince?: string;
  readonly withdrawal?: Withdrawal;
}

export interface Slot {
  readonly id: string;
  readonly station: string;
  readonly startsAt: string;
  readonly endsAt: string;
  readonly specialist: string;
  readonly kinds: readonly EquipmentKind[];
  readonly version: number;
  readonly status: SlotStatus;
  readonly caseId?: string;
  /** Pending offer that holds this appointment as its proposed backup slot. */
  readonly offerId?: string;
  /** Closure interval that overlaps this appointment (marker kept after release). */
  readonly closureId?: string;
}

export interface EventMeta {
  readonly caseId?: string;
  readonly assetId?: string;
  readonly slotId?: string;
  readonly reason?: string;
  readonly closureId?: string;
  readonly offerId?: string;
  readonly waitlistId?: string;
}

export interface Audit {
  readonly action: string;
  readonly actor: string;
  readonly station: string;
  readonly at: string;
  readonly metadata: EventMeta;
}

export type Change =
  | {readonly kind: 'case'; readonly value: CaseRecord}
  | {readonly kind: 'asset'; readonly value: Asset}
  | {readonly kind: 'slot'; readonly value: Slot}
  | {readonly kind: 'closure'; readonly value: ClosureRecord}
  | {readonly kind: 'offer'; readonly value: OfferRecord}
  | {readonly kind: 'waitlist'; readonly value: WaitlistEntry};

export interface ChangeSet {
  readonly changes: readonly Change[];
  readonly audits: readonly Audit[];
}

export interface Result {
  readonly id: string;
  readonly version: number;
  readonly status: string;
}

export interface CommandContext {
  readonly actor: Actor;
  readonly now: string;
}

export type JsonObject = Record<string, unknown>;

export class DeskError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number = 409,
  ) {
    super(message);
  }
}

export function fail(code: string, message: string, status = 409): never {
  throw new DeskError(code, message, status);
}

export function object(input: unknown): JsonObject {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return fail('invalid_body', 'Expected a JSON object', 400);
  }
  return input as JsonObject;
}

export function text(row: JsonObject, field: string, max = 200): string {
  const value = row[field];
  if (typeof value !== 'string' || value.trim() !== value || !value || value.length > max) {
    return fail('invalid_field', 'Invalid text in ' + field, 400);
  }
  if (/\p{Cc}/u.test(value)) {
    return fail('invalid_field', 'Control characters in ' + field, 400);
  }
  return value;
}

export function key(row: JsonObject, field: string): string {
  const value = text(row, field, 72);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(value)) {
    return fail('invalid_field', 'Invalid identifier in ' + field, 400);
  }
  return value;
}

export function integer(row: JsonObject, field: string, min: number, max: number): number {
  const value = row[field];
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    return fail('invalid_field', 'Invalid number in ' + field, 400);
  }
  return value;
}

export function choice<const T extends string>(
  row: JsonObject,
  field: string,
  choices: readonly T[],
): T {
  const value = row[field];
  const match = choices.find(candidate => candidate === value);
  return match ?? fail('invalid_field', 'Unsupported value in ' + field, 400);
}

export function boolean(row: JsonObject, field: string): boolean {
  const value = row[field];
  if (typeof value !== 'boolean') {
    return fail('invalid_field', 'Invalid boolean in ' + field, 400);
  }
  return value;
}

export function keys(row: JsonObject, field: string, maximum = 20): string[] {
  const value = row[field];
  if (!Array.isArray(value) || value.length > maximum) {
    return fail('invalid_field', 'Invalid identifier list in ' + field, 400);
  }
  const result = value.map(item => key({item}, 'item'));
  if (new Set(result).size !== result.length) {
    return fail('invalid_field', 'Repeated identifier in ' + field, 400);
  }
  return result;
}

export function equipmentKind(row: JsonObject, field = 'kind'): EquipmentKind {
  return choice(row, field, equipmentKinds);
}

export function instant(row: JsonObject, field: string): string {
  const value = text(row, field, 28);
  const time = new Date(value);
  if (!Number.isFinite(time.getTime()) || time.toISOString() !== value) {
    return fail('invalid_field', 'Use a UTC ISO timestamp in ' + field, 400);
  }
  return value;
}

export function addMinutes(at: string, minutes: number): string {
  return new Date(Date.parse(at) + minutes * 60_000).toISOString();
}

export function assertRole(actor: Actor, ...roles: readonly StaffRole[]): void {
  if (!roles.includes(actor.role)) {
    fail('forbidden', 'This role cannot perform this operation', 403);
  }
}

export function assertStation(actor: Actor, station: string): void {
  if (actor.station !== station) {
    fail('not_found', 'Record does not exist at this station', 404);
  }
}

export function assertVersion(row: {version: number}, expected: number): void {
  if (row.version !== expected) {
    fail('stale_version', 'Read the latest record before retrying');
  }
}

export function assertFuture(date: string, now: string, field: string): void {
  if (date <= now) {
    fail('invalid_time', field + ' must be in the future', 422);
  }
}

export function present<T>(value: T | undefined, label: string): T {
  return value ?? fail('not_found', label + ' was not found', 404);
}
