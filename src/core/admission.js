import { REJECT_CODES } from './verify.js';
import { ZONE_MAP } from './tickets.js';
import { EntryLedger } from './ledger.js';

function decision(code, extra = {}) {
  const definition = REJECT_CODES[code] ?? REJECT_CODES.E_PACKAGE_MALFORMED;
  return {
    decision: code === 'OK' ? 'ALLOW' : 'DENY',
    code,
    safeMessage: definition.audience,
    operatorMessage: definition.operator,
    at: new Date().toISOString(),
    ...extra,
  };
}

/**
 * 入场放行台：消费已通过核验的场次编号与票包批次，
 * 串行执行消防停检锁、分区容留、重复消费检查，并追加不可变流水。
 */
export class AdmissionDesk {
  constructor({
    gateId = 'GATE-LOCAL-01',
    capacities = {},
    initialOccupancy = {},
    ledger = null,
    now = () => new Date(),
  } = {}) {
    this.gateId = gateId;
    this.now = now;
    this.ledger = ledger ?? new EntryLedger({ gateId });
    this.emergencyLocked = false;
    this.emergencyReason = null;
    this.capacities = new Map();
    this.occupancy = new Map();
    this.consumedTicketIds = new Set();

    for (const zone of ZONE_MAP.values()) {
      this.capacities.set(zone.id, Number.isFinite(capacities[zone.id]) ? capacities[zone.id] : zone.capacity);
      const initial = initialOccupancy[zone.id] ?? 0;
      this.occupancy.set(zone.id, Math.max(0, Math.floor(initial)));
    }
  }

  setEmergencyLock(locked, reason = '消防紧急停检') {
    this.emergencyLocked = Boolean(locked);
    this.emergencyReason = this.emergencyLocked ? reason : null;
    return this.getState();
  }

  syncZoneOccupancy(zoneId, count) {
    if (!ZONE_MAP.has(zoneId)) throw new Error(`Unknown zone: ${zoneId}`);
    const value = Number(count);
    if (!Number.isFinite(value) || value < 0 || !Number.isInteger(value)) {
      throw new TypeError('occupancy count must be a non-negative integer');
    }
    this.occupancy.set(zoneId, value);
    return this.getZoneState(zoneId);
  }

  getZoneState(zoneId) {
    const zone = ZONE_MAP.get(zoneId);
    if (!zone) return null;
    const capacity = this.capacities.get(zoneId);
    const used = this.occupancy.get(zoneId) ?? 0;
    return {
      zoneId,
      zoneName: zone.name,
      adjacent: zone.adjacent,
      capacity,
      occupied: used,
      remaining: Math.max(0, capacity - used),
      full: used >= capacity,
    };
  }

  getState() {
    return {
      gateId: this.gateId,
      emergencyLocked: this.emergencyLocked,
      emergencyReason: this.emergencyReason,
      zones: [...ZONE_MAP.keys()].map((zoneId) => this.getZoneState(zoneId)),
      ledger: this.ledger.toJSON(),
      chain: this.ledger.verifyChain(),
    };
  }

  admit(verification, { operatorId = 'LOCAL_OPERATOR' } = {}) {
    if (!verification || verification.valid !== true || verification.code !== 'OK') {
      return decision(verification?.code ?? 'E_PACKAGE_MALFORMED', {
        admitted: false,
        ticketId: verification?.ticketId ?? null,
      });
    }

    const { ticketId, zoneId, sessionId, batchId, revision } = verification;

    if (!ZONE_MAP.has(zoneId)) {
      return decision('E_ZONE_UNKNOWN', { admitted: false, ticketId, zoneId });
    }

    if (this.emergencyLocked) {
      return decision('E_EMERGENCY_STOP', {
        admitted: false,
        ticketId,
        zoneId,
        sessionId,
        batchId,
        lockReason: this.emergencyReason,
      });
    }

    const zoneState = this.getZoneState(zoneId);
    if (zoneState.full) {
      const adjacentWithSpace = zoneState.adjacent
        .map((adjacentId) => this.getZoneState(adjacentId))
        .filter((zone) => zone && zone.remaining > 0)
        .map((zone) => ({ zoneId: zone.zoneId, zoneName: zone.zoneName, remaining: zone.remaining }));
      return decision('E_ZONE_CAPACITY_FULL', {
        admitted: false,
        ticketId,
        zoneId,
        sessionId,
        batchId,
        zone: zoneState,
        adjacentWithSpace,
      });
    }

    if (this.consumedTicketIds.has(ticketId)) {
      return decision('E_TICKET_REPLAYED', { admitted: false, ticketId, zoneId, batchId });
    }

    const admittedAt = this.now().toISOString();
    const entry = this.ledger.append({
      result: 'ADMIT',
      ticketId,
      sessionId,
      zoneId,
      zoneName: ZONE_MAP.get(zoneId).name,
      batchId,
      packageRevision: revision ?? 1,
      operatorId,
      admittedAt,
    });
    this.consumedTicketIds.add(ticketId);
    this.occupancy.set(zoneId, zoneState.occupied + 1);

    return decision('OK', {
      admitted: true,
      entry,
      zone: this.getZoneState(zoneId),
    });
  }
}
