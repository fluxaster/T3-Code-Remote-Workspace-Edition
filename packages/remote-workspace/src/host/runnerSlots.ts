type Owner = { deviceId: string; keyId: string | null };
type Transition = Owner & { stage: "starting" | "closing" | "cleanupPending" };

export interface RunnerOccupancy {
  total: number;
  device: number;
  key: number;
  starting: number;
  closing: number;
}

/** Live leases are already indexed by the host. Index only their transitions here. */
export class RunnerSlots {
  private readonly active: ReadonlyMap<string, Owner>;
  private readonly transitions = new Map<string, Transition>();

  constructor(active: ReadonlyMap<string, Owner>) {
    this.active = active;
  }

  reserve(leaseId: string, owner: Owner): void {
    if (this.active.has(leaseId) || this.transitions.has(leaseId))
      throw new Error("Duplicate runner lease");
    this.transitions.set(leaseId, {
      deviceId: owner.deviceId,
      keyId: owner.keyId,
      stage: "starting",
    });
  }

  finishOpening(leaseId: string): void {
    if (this.transitions.get(leaseId)?.stage === "starting") this.transitions.delete(leaseId);
  }

  closing({ leaseId, deviceId, keyId }: Owner & { leaseId: string }): () => void {
    const slot: Transition = { deviceId, keyId, stage: "closing" };
    this.transitions.set(leaseId, slot);
    return () => {
      if (this.transitions.get(leaseId) === slot) this.transitions.delete(leaseId);
    };
  }

  cleanupPending(leaseId: string): void {
    const entry = this.transitions.get(leaseId);
    if (entry) entry.stage = "cleanupPending";
  }

  counts(owner?: Owner): RunnerOccupancy {
    const count = { total: 0, device: 0, key: 0, starting: 0, closing: 0 };
    const add = (slot: Owner) => {
      count.total++;
      if (owner && slot.deviceId === owner.deviceId) count.device++;
      if (owner?.keyId && slot.keyId === owner.keyId) count.key++;
    };
    for (const [id, lease] of this.active) if (!this.transitions.has(id)) add(lease);
    for (const entry of this.transitions.values()) {
      add(entry);
      if (entry.stage === "starting") count.starting++;
      else count.closing++;
    }
    return count;
  }
}

export function runnerCapacityError(
  count: RunnerOccupancy,
  limits: { device: number; total: number },
  additional: 0 | 1,
): { code: string; message: string } | undefined {
  if (count.device + additional > limits.device)
    return {
      code: "RUNNER_LIMIT_REACHED",
      message: `Device already has ${count.device} occupied runner slots (limit ${limits.device}). Close an idle session or wait for cleanup.`,
    };
  if (count.total + additional > limits.total)
    return {
      code: "HOST_CAPACITY_REACHED",
      message: `Host already has ${count.total} occupied runner slots (limit ${limits.total}). Close an idle session or wait for cleanup.`,
    };
}
