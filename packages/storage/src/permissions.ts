/**
 * Where a workspace's authored permission model is kept — `amalgative_manage`
 * D15(i), resolved 2026-07-30: **a per-workspace store in this repo, read by each
 * app's `authorize`.**
 *
 * ⚠ **Per WORKSPACE, not per room, and that is the whole reason it is here rather
 * than in room state.** A grant has to be resolvable *before* `join` — the joiner's
 * own `welcome` already carries a roster — and room state is loaded per room, by
 * which time it is too late. It is also the wrong shape: one model governs every
 * project, sheet, report and dashboard in a workspace, and room state governs one
 * room.
 *
 * ⚠ **Manage AUTHORS, this repo RESOLVES.** The refused alternative was Manage
 * pushing a resolved grant per member for the server to cache, and it was refused on
 * a category ground rather than a preference: that is a client deciding what other
 * people may see, which is Manage's invariant 6 and precisely the "UI convenience
 * wearing a permission's clothes" its `docs/hosting.md` §2.6 rejects. What crosses
 * the boundary is the RULES; what never crosses it is the answer.
 *
 * ⚠ **Whole-model read and write, deliberately.** A workspace's assignments and
 * views are small, they are read on every join and written by an admin now and
 * again, and partial updates would need a merge policy nobody has specified. When
 * that stops being true the interface can grow; it must not grow a merge policy by
 * accident first.
 */

import { WorkspacePermissionsSchema, type WorkspacePermissions } from "@amalgative/protocol";

export interface PermissionStore {
  /**
   * A workspace's authored model, or `null` if it has never been written.
   *
   * ⚠ **`null` means "nothing is authored", which grants NOBODY anything.** It must
   * never be read as "no restrictions": a workspace whose model failed to load and a
   * workspace that trusts everyone are the same value, and only one of them is safe.
   */
  loadPermissions(workspaceId: string): Promise<WorkspacePermissions | null>;
  /** Replace a workspace's model. */
  savePermissions(model: WorkspacePermissions): Promise<void>;
}

/**
 * Postgres-backed, and **pg only** — no Redis, no S3.
 *
 * ⚠ **It exists because the CONTROL PLANE needs a permission store and nothing
 * else a `CloudStore` provides.** The CP resolves a ticket's role from the model
 * (`docs/hosting.md` §2.8) and never touches a room snapshot or a blob, so making
 * it construct a full `CloudStore` would mean giving it a Redis and an S3 it has no
 * use for — three connections to answer one question.
 *
 * ⚠ **`CloudStore` delegates to this rather than repeating the SQL.** Two copies of
 * the same statements is two things to migrate, and the one nobody remembers is the
 * one that silently reads an older shape.
 */
export class PgPermissionStore implements PermissionStore {
  private readonly pg: PgQuery;
  // ⚠ Assigned in the body rather than as a parameter property: this repo runs its
  // TypeScript directly under `erasableSyntaxOnly`, which has no room for syntax
  // that emits code.
  constructor(pg: PgQuery) {
    this.pg = pg;
  }

  /** Idempotent, and safe to run alongside `CloudStore.migrate()`. */
  async migrate(): Promise<void> {
    await this.pg.query(PERMISSIONS_TABLE_DDL);
  }

  /**
   * ⚠ **Re-validated on the way out.** The row may predate a field or have been
   * edited by hand. A model that fails to parse must read as *nothing is authored*,
   * which grants nobody anything — never as a partially-understood model, which
   * grants whatever survived the misreading.
   */
  async loadPermissions(workspaceId: string): Promise<WorkspacePermissions | null> {
    const { rows } = await this.pg.query<{ model: unknown }>(
      "SELECT model FROM workspace_permissions WHERE workspace_id = $1",
      [workspaceId],
    );
    if (rows.length === 0) return null;
    // ⚠ A JSONB column comes back parsed from a real driver and as TEXT from some
    // fakes and poolers. Both are ordinary, so both are handled here rather than
    // being a difference somebody discovers in production.
    const raw = typeof rows[0]!.model === "string" ? safeJson(rows[0]!.model as string) : rows[0]!.model;
    const parsed = WorkspacePermissionsSchema.safeParse(raw);
    return parsed.success ? parsed.data : null;
  }

  async savePermissions(model: WorkspacePermissions): Promise<void> {
    await this.pg.query(
      `INSERT INTO workspace_permissions (workspace_id, model) VALUES ($1, $2)
       ON CONFLICT (workspace_id) DO UPDATE SET model = $2, updated_at = now()`,
      [model.workspaceId, JSON.stringify(model)],
    );
  }
}

/** The one thing this store needs from a Postgres client. */
export interface PgQuery {
  query<T = unknown>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
}

/**
 * ⚠ The workspace IS the tenant on cloud (decided 2026-07-30) — a room id carries a
 * project and never a workspace. ⚠ JSONB rather than columns: Manage owns the shape
 * and this repo vendors it, so a normalised schema would be a second definition to
 * migrate every time an assignment gains a field.
 */
export const PERMISSIONS_TABLE_DDL = `
  CREATE TABLE IF NOT EXISTS workspace_permissions (
    workspace_id TEXT PRIMARY KEY,
    model        JSONB NOT NULL,
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
  )`;

/** JSON.parse that answers `null` rather than throwing. */
function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** In-memory — tests, and any host that has no durable store yet. */
export class MemoryPermissionStore implements PermissionStore {
  private readonly models = new Map<string, WorkspacePermissions>();

  async loadPermissions(workspaceId: string): Promise<WorkspacePermissions | null> {
    return this.models.get(workspaceId) ?? null;
  }
  async savePermissions(model: WorkspacePermissions): Promise<void> {
    this.models.set(model.workspaceId, model);
  }
}
