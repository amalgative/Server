/**
 * Tenant + seat registry. In-memory here (the interface + single-node path);
 * production backs this with Postgres (the CloudStore's tenants/seats tables) and
 * the billing webhook keeps it current. `capacityOf` is what the seat meter and
 * ticket issuance read to enforce "$10/user/month" as a hard seat ceiling.
 */
import { storageLimitBytes, quotaStatus, type Tier, type QuotaStatus } from "@amalgative/licensing";

export interface Tenant {
  id: string;
  /** Human subject (org name / billing email). */
  subject: string;
  /** Paid concurrent seats (subscription quantity). */
  seats: number;
  /** Entitlement expiry epoch ms, or null while active/perpetual. */
  exp: number | null;
  /** Plan tier (drives the storage limit). Defaults to hosted-seat. */
  tier?: Tier;
  /** Bytes of PDF + snapshot storage in use. */
  storageUsedBytes?: number;
}

export class TenantStore {
  private readonly tenants = new Map<string, Tenant>();

  upsert(t: Tenant): void {
    // Preserve accumulated usage across a plan/seat change unless explicitly set.
    const prior = this.tenants.get(t.id);
    this.tenants.set(t.id, {
      tier: "hosted-seat",
      storageUsedBytes: prior?.storageUsedBytes ?? 0,
      ...t,
    });
  }

  /** Add (or subtract) storage usage; never goes below 0. Returns the new total. */
  addUsage(id: string, deltaBytes: number): number {
    const t = this.tenants.get(id);
    if (!t) return 0;
    t.storageUsedBytes = Math.max(0, (t.storageUsedBytes ?? 0) + deltaBytes);
    return t.storageUsedBytes;
  }

  /** Storage quota status for a tenant (used vs plan limit). */
  quotaOf(id: string): QuotaStatus {
    const t = this.tenants.get(id);
    if (!t) return quotaStatus(0, 0);
    return quotaStatus(t.storageUsedBytes ?? 0, storageLimitBytes(t.tier ?? "hosted-seat", t.seats));
  }
  get(id: string): Tenant | undefined {
    return this.tenants.get(id);
  }
  list(): Tenant[] {
    return [...this.tenants.values()];
  }
  remove(id: string): void {
    this.tenants.delete(id);
  }
  /** Paid seat cap for a tenant (0 if unknown/unpaid → all joins rejected). */
  capacityOf(id: string, now = Date.now()): number {
    const t = this.tenants.get(id);
    if (!t) return 0;
    if (t.exp !== null && t.exp <= now) return 0; // lapsed subscription
    return t.seats;
  }
}
