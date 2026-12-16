/** In-memory RoomStore — tests + ephemeral rooms. Nothing survives a restart. */
import type {
  ChatMessage,
  DraftLogEntry,
  DraftSnapshot,
  MarkupOp,
  RoomSnapshot,
} from "@amalgative/protocol";
import type { DraftStore, RoomStore } from "./store.ts";
import { CHAT_PAGE_MAX, type ChatStore } from "./chat.ts";
import {
  huddleBlobPrefix,
  isDueForPurge,
  isRoomOfHuddle,
  pdfBlobKey,
  purgeEventOf,
  tombstoneOf,
  type PurgeOptions,
  type AddDocumentResult,
  type DocumentPatch,
  type PatchDocumentResult,
  type HuddleDocumentRecord,
  type HuddleEventRecord,
  type HuddleHostRecord,
  type HuddleInviteRecord,
  type HuddleRecord,
  type HuddleRoundRecord,
  type HuddleStore,
  type HuddleVerificationRecord,
  type HuddleDeviceTokenRecord,
} from "./huddles.ts";
import { isWithinFolder, parentFolder, planroomFileRoom } from "@amalgative/protocol";
import {
  isRoomOfPlanroom,
  markupSetBlobKey,
  nameKey,
  planroomBlobPrefix,
  planroomTombstoneOf,
  retentionVictims,
  shareIsLive,
  type AddFileResult,
  type CheckinResult,
  type CheckoutRecord,
  type CheckoutResult,
  type DeleteFileResult,
  type FolderResult,
  type MarkupSetResult,
  type NewFile,
  type NewVersion,
  type PatchFileResult,
  type PinResult,
  type PlanroomEventRecord,
  type PlanroomFileRecord,
  type PlanroomInviteRecord,
  type PlanroomMarkupSetRecord,
  type PlanroomRecord,
  type PlanroomReviewRecord,
  type PlanroomShareRecord,
  type PlanroomStore,
  type PlanroomVersionRecord,
  type ReleaseResult,
} from "./planrooms.ts";

/**
 * ⚠ Records go in and come out as COPIES. SQLite hands back a fresh object on every
 * read, so a caller that mutated what it was given changes nothing; a memory store that
 * returned its own object would let that mutation silently rewrite stored state, and the
 * two backends would disagree about the property every test here relies on.
 */
const copy = <T>(v: T): T => structuredClone(v);

export class MemoryStore implements RoomStore, DraftStore, HuddleStore, PlanroomStore, ChatStore {
  private readonly snapshots = new Map<string, RoomSnapshot>();
  private readonly logs = new Map<string, { clock: number; op: MarkupOp }[]>();
  private readonly blobs = new Map<string, Uint8Array>();
  private readonly chat = new Map<string, ChatMessage[]>();
  /**
   * Draft's deltas, keyed `roomId` → `branch:seq` → entry.
   *
   * ⚠ **Keyed rather than pushed, so a replayed append is a no-op** — the same
   * dedup `INSERT OR IGNORE` gives the SQLite store. A memory store that silently
   * accepted a duplicate would make the two implementations disagree about the one
   * property Draft's history depends on, and the tests run against this one.
   */
  private readonly draftLogs = new Map<string, Map<string, DraftLogEntry>>();
  private readonly draftStates = new Map<string, DraftSnapshot>();

  async loadSnapshot(roomId: string): Promise<RoomSnapshot | null> {
    return this.snapshots.get(roomId) ?? null;
  }
  async saveSnapshot(roomId: string, snapshot: RoomSnapshot): Promise<void> {
    this.snapshots.set(roomId, snapshot);
  }
  async appendOps(roomId: string, ops: MarkupOp[], clock: number): Promise<void> {
    const log = this.logs.get(roomId) ?? [];
    // `clock` is the latest; assign descending clocks to the batch tail.
    const base = clock - ops.length;
    ops.forEach((op, i) => log.push({ clock: base + i + 1, op }));
    this.logs.set(roomId, log);
  }
  async opsSince(roomId: string, since: number): Promise<MarkupOp[]> {
    return (this.logs.get(roomId) ?? []).filter((e) => e.clock > since).map((e) => e.op);
  }
  async appendDraft(roomId: string, entries: readonly DraftLogEntry[]): Promise<void> {
    let log = this.draftLogs.get(roomId);
    if (!log) {
      log = new Map();
      this.draftLogs.set(roomId, log);
    }
    for (const e of entries) {
      const key = `${e.branch}:${e.seq}`;
      if (!log.has(key)) log.set(key, e);
    }
  }
  async loadDraft(roomId: string): Promise<DraftLogEntry[]> {
    return [...(this.draftLogs.get(roomId)?.values() ?? [])];
  }
  async putDraftState(roomId: string, state: DraftSnapshot): Promise<void> {
    this.draftStates.set(roomId, state);
  }
  async loadDraftState(roomId: string): Promise<DraftSnapshot | null> {
    return this.draftStates.get(roomId) ?? null;
  }
  async putBlob(key: string, bytes: Uint8Array): Promise<void> {
    this.blobs.set(key, bytes);
  }
  async getBlob(key: string): Promise<Uint8Array | null> {
    return this.blobs.get(key) ?? null;
  }
  async close(): Promise<void> {}

  /* ── Huddles (docs/HUDDLE.md §A2.1) ────────────────────────────────────── */

  private readonly huddles = new Map<string, HuddleRecord>();
  private readonly huddleDocs = new Map<string, Map<string, HuddleDocumentRecord>>();
  private readonly huddleInvites = new Map<string, Map<string, HuddleInviteRecord>>();
  private readonly huddleRounds = new Map<string, Map<number, HuddleRoundRecord>>();
  private readonly huddleEvents = new Map<string, HuddleEventRecord[]>();
  private readonly huddleHosts = new Map<string, HuddleHostRecord>();

  async createHuddle(h: HuddleRecord): Promise<void> {
    if (this.huddles.has(h.id)) throw new Error(`huddle ${h.id} already exists`);
    /* ⚠ SQLite's `code_lookup UNIQUE` throws on a collision; so must this, or a test
       against memory passes a case the real store refuses. */
    for (const other of this.huddles.values()) {
      if (other.codeLookup === h.codeLookup) throw new Error("UNIQUE constraint failed: huddles.code_lookup");
    }
    this.huddles.set(h.id, copy(h));
  }
  async getHuddle(id: string): Promise<HuddleRecord | null> {
    const h = this.huddles.get(id);
    return h ? copy(h) : null;
  }
  async findHuddleByCodeLookup(codeLookup: string): Promise<HuddleRecord | null> {
    for (const h of this.huddles.values()) if (h.codeLookup === codeLookup) return copy(h);
    return null;
  }
  async updateHuddle(h: HuddleRecord): Promise<void> {
    if (!this.huddles.has(h.id)) throw new Error(`no huddle ${h.id}`);
    this.huddles.set(h.id, copy(h));
  }
  async listHuddles(): Promise<HuddleRecord[]> {
    return [...this.huddles.values()].sort((a, b) => a.createdAt - b.createdAt).map(copy);
  }

  async putHuddleDocument(d: HuddleDocumentRecord): Promise<void> {
    const m = this.huddleDocs.get(d.huddleId) ?? new Map();
    m.set(d.docId, copy(d));
    this.huddleDocs.set(d.huddleId, m);
  }
  /** ⚠ No `await` in the body: memory's atomicity is that nothing else runs until it returns. */
  async addHuddleDocument(d: Omit<HuddleDocumentRecord, "position">, pdf: Uint8Array): Promise<AddDocumentResult> {
    const h = this.huddles.get(d.huddleId);
    if (!h || h.state === "purged") return { ok: false, reason: "gone" };
    if (h.state !== "open") return { ok: false, reason: "not-open" };
    const m = this.huddleDocs.get(d.huddleId) ?? new Map<string, HuddleDocumentRecord>();
    if (m.has(d.docId)) return { ok: false, reason: "exists" };
    const doc: HuddleDocumentRecord = { ...copy(d), position: [...m.values()].reduce((p, x) => Math.max(p, x.position + 1), 0) };
    this.blobs.set(pdfBlobKey(d.pdfHash), pdf);
    m.set(d.docId, copy(doc));
    this.huddleDocs.set(d.huddleId, m);
    return { ok: true, doc };
  }
  async patchHuddleDocument(huddleId: string, docId: string, patch: DocumentPatch): Promise<PatchDocumentResult> {
    const h = this.huddles.get(huddleId);
    if (!h || h.state === "purged") return { ok: false, reason: "gone" };
    if (h.state !== "open") return { ok: false, reason: "not-open" };
    const before = this.huddleDocs.get(huddleId)?.get(docId);
    if (!before) return { ok: false, reason: "missing" };
    const doc: HuddleDocumentRecord = { ...copy(before), ...patch };
    this.huddleDocs.get(huddleId)!.set(docId, copy(doc));
    return { ok: true, before: copy(before), doc };
  }
  private verifications = new Map<string, HuddleVerificationRecord>();
  private deviceTokens = new Map<string, HuddleDeviceTokenRecord>();
  async getVerification(huddleId: string, email: string): Promise<HuddleVerificationRecord | null> {
    const v = this.verifications.get(`${huddleId}\u0000${email}`);
    return v ? copy(v) : null;
  }
  async putVerification(v: HuddleVerificationRecord): Promise<void> {
    this.verifications.set(`${v.huddleId}\u0000${v.email}`, copy(v));
  }
  async putDeviceToken(t: HuddleDeviceTokenRecord): Promise<void> {
    if (this.deviceTokens.has(t.tokenHash)) throw new Error("device token exists");
    this.deviceTokens.set(t.tokenHash, copy(t));
  }
  async findDeviceToken(tokenHash: string): Promise<HuddleDeviceTokenRecord | null> {
    const t = this.deviceTokens.get(tokenHash);
    return t ? copy(t) : null;
  }
  async revokeDeviceTokens(huddleId: string, email: string, at: number): Promise<void> {
    for (const t of this.deviceTokens.values()) if (t.huddleId === huddleId && t.email === email && t.revokedAt === undefined) t.revokedAt = at;
  }
  async listHuddleDocuments(huddleId: string): Promise<HuddleDocumentRecord[]> {
    return [...(this.huddleDocs.get(huddleId)?.values() ?? [])].sort((a, b) => a.position - b.position).map(copy);
  }

  async putHuddleInvite(i: HuddleInviteRecord): Promise<void> {
    const m = this.huddleInvites.get(i.huddleId) ?? new Map();
    m.set(i.email, copy(i));
    this.huddleInvites.set(i.huddleId, m);
  }
  async removeHuddleInvite(huddleId: string, email: string): Promise<void> {
    this.huddleInvites.get(huddleId)?.delete(email);
  }
  async listHuddleInvites(huddleId: string): Promise<HuddleInviteRecord[]> {
    return [...(this.huddleInvites.get(huddleId)?.values() ?? [])].sort((a, b) => a.invitedAt - b.invitedAt).map(copy);
  }

  async putHuddleRound(r: HuddleRoundRecord): Promise<void> {
    const m = this.huddleRounds.get(r.huddleId) ?? new Map();
    m.set(r.round, copy(r));
    this.huddleRounds.set(r.huddleId, m);
  }
  async listHuddleRounds(huddleId: string): Promise<HuddleRoundRecord[]> {
    return [...(this.huddleRounds.get(huddleId)?.values() ?? [])].sort((a, b) => a.round - b.round).map(copy);
  }

  async appendHuddleEvent(e: HuddleEventRecord): Promise<void> {
    const log = this.huddleEvents.get(e.huddleId) ?? [];
    log.push(copy(e));
    this.huddleEvents.set(e.huddleId, log);
  }
  async listHuddleEvents(huddleId: string): Promise<HuddleEventRecord[]> {
    return (this.huddleEvents.get(huddleId) ?? []).map(copy);
  }

  async upsertHuddleHost(h: HuddleHostRecord): Promise<void> {
    this.huddleHosts.set(h.identity, copy(h));
  }
  async getHuddleHost(identity: string): Promise<HuddleHostRecord | null> {
    const h = this.huddleHosts.get(identity);
    return h ? copy(h) : null;
  }
  async listHuddleHosts(): Promise<HuddleHostRecord[]> {
    return [...this.huddleHosts.values()].sort((a, b) => a.addedAt - b.addedAt).map(copy);
  }
  async removeHuddleHost(identity: string): Promise<void> {
    this.huddleHosts.delete(identity);
  }

  async pdfReferences(pdfHash: string): Promise<number> {
    return this.pdfReferencesNow(pdfHash);
  }

  /** Synchronous, so a purge can count and delete with no `await` in between. */
  /* ⚠⚠ THE ONE COUNT — Huddle documents AND live Plan Room versions (`sqlite.ts` explains). */
  private pdfReferencesNow(pdfHash: string): number {
    let n = 0;
    for (const docs of this.huddleDocs.values()) for (const d of docs.values()) if (d.pdfHash === pdfHash) n++;
    for (const list of this.prVersions.values()) for (const v of list) if (v.pdfHash === pdfHash && v.removedAt === undefined) n++;
    return n;
  }

  /**
   * Delete a Huddle's rooms (snapshot, op log, Draft state) and child rows, then release
   * every PDF blob nothing else references. Returns the released keys, sorted.
   *
   * ⚠ SYNCHRONOUS on purpose: this store's "transaction" is one uninterrupted run of
   * JavaScript. An `await` in here would let another caller add a document naming a
   * blob between the count and the delete — the in-flight-upload hazard (§A8).
   */
  private dropHuddleContentsNow(huddleId: string): string[] {
    const docs = [...(this.huddleDocs.get(huddleId)?.values() ?? [])];
    /* Rows first, so the reference count below no longer sees this Huddle. */
    this.huddleDocs.delete(huddleId);
    this.huddleInvites.delete(huddleId);
    this.huddleRounds.delete(huddleId);
    this.huddleEvents.delete(huddleId);
    for (const [k, v] of [...this.verifications]) if (v.huddleId === huddleId) this.verifications.delete(k);
    for (const [k, t] of [...this.deviceTokens]) if (t.huddleId === huddleId) this.deviceTokens.delete(k);
    /* ⚠ Rooms by exact id and exact prefix (`isRoomOfHuddle`). A bare `startsWith(id)`
       would also match a different Huddle whose id merely begins with this one. */
    for (const map of [this.snapshots, this.logs, this.draftLogs, this.draftStates, this.chat] as Map<string, unknown>[]) {
      for (const room of [...map.keys()]) if (isRoomOfHuddle(room, huddleId)) map.delete(room);
    }
    const released: string[] = [];
    for (const hash of new Set(docs.map((d) => d.pdfHash))) {
      if (this.pdfReferencesNow(hash) === 0 && this.blobs.delete(pdfBlobKey(hash))) released.push(pdfBlobKey(hash));
    }
    return released.sort();
  }

  async deleteHuddle(huddleId: string): Promise<string[]> {
    this.huddles.delete(huddleId);
    return this.dropHuddleContentsNow(huddleId);
  }

  async purgeHuddle(huddleId: string, opts: PurgeOptions): Promise<string[] | null> {
    const h = this.huddles.get(huddleId);
    if (!h || h.state === "purged") return null;
    if (opts.onlyIfDue && !isDueForPurge(h, opts.at)) return null;
    const released = this.dropHuddleContentsNow(huddleId);
    /* §A5's round archives are this Huddle's alone — not content-addressed, no count. */
    for (const key of [...this.blobs.keys()]) if (key.startsWith(huddleBlobPrefix(huddleId))) this.blobs.delete(key);
    this.huddles.set(huddleId, tombstoneOf(h, opts.at));
    this.huddleEvents.set(huddleId, [purgeEventOf(h, released, opts)]);
    return released;
  }

  /* ── Plan Rooms (docs/PLANROOM.md §2.1) ──────────────────────────────────
     ⚠ Every method below that decides on state it read runs with NO `await` in its body:
     memory's transaction is one uninterrupted run of JavaScript (the Huddle rule). */

  private readonly planrooms = new Map<string, PlanroomRecord>();
  private readonly prFolders = new Map<string, Set<string>>();
  private readonly prFiles = new Map<string, Map<string, PlanroomFileRecord>>();
  private readonly prVersions = new Map<string, PlanroomVersionRecord[]>();
  private readonly prInvites = new Map<string, Map<string, PlanroomInviteRecord>>();
  private readonly prEvents = new Map<string, PlanroomEventRecord[]>();
  private readonly prShares = new Map<string, PlanroomShareRecord>();
  private readonly prReviews: PlanroomReviewRecord[] = [];
  private readonly prSets = new Map<string, PlanroomMarkupSetRecord>();

  async createPlanroom(p: PlanroomRecord): Promise<void> {
    if (this.planrooms.has(p.id)) throw new Error(`plan room ${p.id} already exists`);
    for (const o of this.planrooms.values()) if (o.codeLookup === p.codeLookup) throw new Error("UNIQUE constraint failed: planrooms.code_lookup");
    this.planrooms.set(p.id, copy(p));
  }
  async getPlanroom(id: string): Promise<PlanroomRecord | null> {
    const p = this.planrooms.get(id);
    return p ? copy(p) : null;
  }
  async findPlanroomByCodeLookup(codeLookup: string): Promise<PlanroomRecord | null> {
    for (const p of this.planrooms.values()) if (p.codeLookup === codeLookup) return copy(p);
    return null;
  }
  async updatePlanroom(p: PlanroomRecord): Promise<void> {
    if (!this.planrooms.has(p.id)) throw new Error(`no plan room ${p.id}`);
    this.planrooms.set(p.id, copy(p));
  }
  async listPlanrooms(): Promise<PlanroomRecord[]> {
    return [...this.planrooms.values()].sort((a, b) => a.createdAt - b.createdAt).map(copy);
  }

  private prOpen(id: string): boolean {
    return this.planrooms.get(id)?.state === "open";
  }
  private prFolderSet(id: string): Set<string> {
    let s = this.prFolders.get(id);
    if (!s) this.prFolders.set(id, (s = new Set()));
    return s;
  }
  private prFolderExists(id: string, path: string): boolean {
    return path === "/" || this.prFolderSet(id).has(path);
  }
  private prFileMap(id: string): Map<string, PlanroomFileRecord> {
    let m = this.prFiles.get(id);
    if (!m) this.prFiles.set(id, (m = new Map()));
    return m;
  }
  private prNameTaken(id: string, folder: string, name: string, except?: string): boolean {
    for (const f of this.prFileMap(id).values()) if (f.folder === folder && nameKey(f.name) === nameKey(name) && f.fileId !== except) return true;
    return false;
  }
  private prNextPosition(id: string, folder: string): number {
    let p = 0;
    for (const f of this.prFileMap(id).values()) if (f.folder === folder) p = Math.max(p, f.position + 1);
    return p;
  }
  private prVersionList(id: string): PlanroomVersionRecord[] {
    let l = this.prVersions.get(id);
    if (!l) this.prVersions.set(id, (l = []));
    return l;
  }

  async listFolders(planroomId: string): Promise<string[]> {
    return ["/", ...this.prFolderSet(planroomId)].sort();
  }
  async createFolder(planroomId: string, path: string, _by: string, _at: number): Promise<FolderResult> {
    if (!this.prOpen(planroomId)) return { ok: false, reason: "gone" };
    if (this.prFolderExists(planroomId, path)) return { ok: false, reason: "exists" };
    const parent = parentFolder(path);
    if (parent === null || !this.prFolderExists(planroomId, parent)) return { ok: false, reason: "no-parent" };
    this.prFolderSet(planroomId).add(path);
    return { ok: true };
  }
  async moveFolder(planroomId: string, from: string, to: string): Promise<FolderResult> {
    if (!this.prOpen(planroomId)) return { ok: false, reason: "gone" };
    if (from === "/" || !this.prFolderExists(planroomId, from)) return { ok: false, reason: "missing" };
    if (isWithinFolder(to, from)) return { ok: false, reason: "into-itself" };
    if (this.prFolderExists(planroomId, to)) return { ok: false, reason: "exists" };
    const parent = parentFolder(to);
    if (parent === null || !this.prFolderExists(planroomId, parent)) return { ok: false, reason: "no-parent" };
    const rewrite = (p: string) => to + p.slice(from.length);
    const set = this.prFolderSet(planroomId);
    for (const p of [...set]) if (isWithinFolder(p, from)) { set.delete(p); set.add(rewrite(p)); }
    for (const f of this.prFileMap(planroomId).values()) if (isWithinFolder(f.folder, from)) f.folder = rewrite(f.folder);
    return { ok: true };
  }
  async deleteFolder(planroomId: string, path: string): Promise<FolderResult> {
    if (!this.prOpen(planroomId)) return { ok: false, reason: "gone" };
    if (path === "/" || !this.prFolderExists(planroomId, path)) return { ok: false, reason: "missing" };
    const sub = [...this.prFolderSet(planroomId)].some((p) => p !== path && isWithinFolder(p, path));
    const files = [...this.prFileMap(planroomId).values()].some((f) => f.folder === path);
    if (sub || files) return { ok: false, reason: "not-empty" };
    this.prFolderSet(planroomId).delete(path);
    return { ok: true };
  }

  async addFile(f: NewFile, pdf: Uint8Array): Promise<AddFileResult> {
    if (!this.prOpen(f.planroomId)) return { ok: false, reason: "gone" };
    if (!this.prFolderExists(f.planroomId, f.folder)) return { ok: false, reason: "no-folder" };
    if (this.prFileMap(f.planroomId).has(f.fileId)) return { ok: false, reason: "id-exists" };
    if (this.prNameTaken(f.planroomId, f.folder, f.name)) return { ok: false, reason: "name-taken" };
    const file: PlanroomFileRecord = {
      planroomId: f.planroomId, fileId: f.fileId, folder: f.folder, name: f.name, position: this.prNextPosition(f.planroomId, f.folder),
      currentVersion: 1, addedBy: f.addedBy, addedAt: f.addedAt,
    };
    const version: PlanroomVersionRecord = {
      planroomId: f.planroomId, fileId: f.fileId, version: 1, pdfHash: f.pdfHash, bytes: f.bytes, author: f.addedBy, at: f.addedAt,
      ...(f.note ? { note: f.note } : {}),
    };
    this.blobs.set(pdfBlobKey(f.pdfHash), pdf);
    this.prFileMap(f.planroomId).set(f.fileId, copy(file));
    this.prVersionList(f.planroomId).push(copy(version));
    return { ok: true, file, version };
  }
  async getFile(planroomId: string, fileId: string): Promise<PlanroomFileRecord | null> {
    const f = this.prFiles.get(planroomId)?.get(fileId);
    return f ? copy(f) : null;
  }
  async listFiles(planroomId: string): Promise<PlanroomFileRecord[]> {
    return [...this.prFileMap(planroomId).values()]
      .sort((a, b) => (a.folder < b.folder ? -1 : a.folder > b.folder ? 1 : a.position - b.position || (a.fileId < b.fileId ? -1 : 1)))
      .map(copy);
  }
  async patchFile(planroomId: string, fileId: string, patch: { name?: string; folder?: string; position?: number }): Promise<PatchFileResult> {
    if (!this.prOpen(planroomId)) return { ok: false, reason: "gone" };
    const before = this.prFileMap(planroomId).get(fileId);
    if (!before) return { ok: false, reason: "missing" };
    const folder = patch.folder ?? before.folder;
    const name = patch.name ?? before.name;
    if (!this.prFolderExists(planroomId, folder)) return { ok: false, reason: "no-folder" };
    if (this.prNameTaken(planroomId, folder, name, fileId)) return { ok: false, reason: "name-taken" };
    const moved = folder !== before.folder;
    const position = patch.position ?? (moved ? this.prNextPosition(planroomId, folder) : before.position);
    const file = { ...copy(before), folder, name, position };
    this.prFileMap(planroomId).set(fileId, copy(file));
    return { ok: true, file };
  }
  async deleteFile(planroomId: string, fileId: string): Promise<DeleteFileResult> {
    if (!this.prOpen(planroomId)) return { ok: false, reason: "gone" };
    const f = this.prFileMap(planroomId).get(fileId);
    if (!f) return { ok: false, reason: "missing" };
    if (f.checkout) return { ok: false, reason: "checked-out", checkout: copy(f.checkout) };
    return { ok: true, released: this.prDropFile(planroomId, fileId) };
  }
  /** Synchronous: rows first, so the ONE count below no longer sees this file. */
  private prDropFile(planroomId: string, fileId: string): string[] {
    const list = this.prVersionList(planroomId);
    const hashes = list.filter((v) => v.fileId === fileId && v.removedAt === undefined).map((v) => v.pdfHash);
    this.prVersions.set(planroomId, list.filter((v) => v.fileId !== fileId));
    this.prFileMap(planroomId).delete(fileId);
    for (const [id, m] of [...this.prSets]) if (m.planroomId === planroomId && m.fileId === fileId) { this.prSets.delete(id); this.blobs.delete(markupSetBlobKey(planroomId, id)); }
    for (let i = this.prReviews.length - 1; i >= 0; i--) if (this.prReviews[i]!.planroomId === planroomId && this.prReviews[i]!.fileId === fileId) this.prReviews.splice(i, 1);
    for (const [id, s] of [...this.prShares]) if (s.planroomId === planroomId && s.fileId === fileId) this.prShares.delete(id);
    const room = planroomFileRoom(planroomId, fileId);
    for (const map of [this.snapshots, this.logs, this.draftLogs, this.draftStates] as Map<string, unknown>[]) map.delete(room);
    return this.prRelease(hashes);
  }
  private prRelease(hashes: readonly string[]): string[] {
    const released: string[] = [];
    for (const hash of new Set(hashes)) if (this.pdfReferencesNow(hash) === 0 && this.blobs.delete(pdfBlobKey(hash))) released.push(pdfBlobKey(hash));
    return released.sort();
  }
  async listVersions(planroomId: string, fileId: string): Promise<PlanroomVersionRecord[]> {
    return this.prVersionList(planroomId).filter((v) => v.fileId === fileId).sort((a, b) => b.version - a.version).map(copy);
  }

  async checkout(planroomId: string, fileId: string, c: CheckoutRecord): Promise<CheckoutResult> {
    if (!this.prOpen(planroomId)) return { ok: false, reason: "gone" };
    const f = this.prFileMap(planroomId).get(fileId);
    if (!f) return { ok: false, reason: "missing" };
    if (f.checkout) return { ok: false, reason: "held", checkout: copy(f.checkout) };
    f.checkout = copy(c);
    return { ok: true, file: copy(f) };
  }
  async checkin(planroomId: string, fileId: string, holder: string, v: NewVersion, pdf: Uint8Array): Promise<CheckinResult> {
    if (!this.prOpen(planroomId)) return { ok: false, reason: "gone" };
    const f = this.prFileMap(planroomId).get(fileId);
    if (!f) return { ok: false, reason: "missing" };
    if (!f.checkout || f.checkout.holder !== holder) return { ok: false, reason: "not-holder", checkout: f.checkout ? copy(f.checkout) : null };
    const cur = this.prVersionList(planroomId).find((x) => x.fileId === fileId && x.version === f.currentVersion);
    let version: PlanroomVersionRecord | null = null;
    if (!cur || cur.pdfHash !== v.pdfHash) {
      version = { planroomId, fileId, version: f.currentVersion + 1, pdfHash: v.pdfHash, bytes: v.bytes, author: holder, at: v.at, ...(v.note ? { note: v.note } : {}) };
      this.blobs.set(pdfBlobKey(v.pdfHash), pdf);
      this.prVersionList(planroomId).push(copy(version));
      f.currentVersion = version.version;
    }
    delete f.checkout;
    return { ok: true, file: copy(f), version };
  }
  async releaseCheckout(planroomId: string, fileId: string, holder?: string): Promise<ReleaseResult> {
    if (!this.prOpen(planroomId)) return { ok: false, reason: "gone" };
    const f = this.prFileMap(planroomId).get(fileId);
    if (!f) return { ok: false, reason: "missing" };
    if (!f.checkout) return { ok: false, reason: "not-held" };
    if (holder !== undefined && f.checkout.holder !== holder) return { ok: false, reason: "not-holder", checkout: copy(f.checkout) };
    const released = f.checkout;
    delete f.checkout;
    return { ok: true, released: copy(released) };
  }

  async putPlanroomInvite(i: PlanroomInviteRecord): Promise<void> {
    let m = this.prInvites.get(i.planroomId);
    if (!m) this.prInvites.set(i.planroomId, (m = new Map()));
    const prior = m.get(i.email);
    m.set(i.email, copy(prior ? { ...i, invitedAt: prior.invitedAt } : i));
  }
  async removePlanroomInvite(planroomId: string, email: string): Promise<void> {
    this.prInvites.get(planroomId)?.delete(email);
  }
  async listPlanroomInvites(planroomId: string): Promise<PlanroomInviteRecord[]> {
    return [...(this.prInvites.get(planroomId)?.values() ?? [])].sort((a, b) => a.invitedAt - b.invitedAt || (a.email < b.email ? -1 : 1)).map(copy);
  }
  async appendPlanroomEvent(e: PlanroomEventRecord): Promise<void> {
    const l = this.prEvents.get(e.planroomId) ?? [];
    l.push(copy(e));
    this.prEvents.set(e.planroomId, l);
  }
  async listPlanroomEvents(planroomId: string): Promise<PlanroomEventRecord[]> {
    return (this.prEvents.get(planroomId) ?? []).map(copy);
  }

  private prVersionLive(planroomId: string, fileId: string, version: number): "live" | "missing" | "removed" {
    const v = this.prVersionList(planroomId).find((x) => x.fileId === fileId && x.version === version);
    return !v ? "missing" : v.removedAt === undefined ? "live" : "removed";
  }
  async putShare(s: PlanroomShareRecord): Promise<PinResult> {
    if (!this.prOpen(s.planroomId)) return { ok: false, reason: "gone" };
    const live = this.prVersionLive(s.planroomId, s.fileId, s.version);
    if (live !== "live") return { ok: false, reason: live };
    this.prShares.set(s.linkId, copy(s));
    return { ok: true };
  }
  async getShare(linkId: string): Promise<PlanroomShareRecord | null> {
    const s = this.prShares.get(linkId);
    return s ? copy(s) : null;
  }
  async revokeShare(linkId: string, at: number): Promise<void> {
    const s = this.prShares.get(linkId);
    if (s && s.revokedAt === undefined) s.revokedAt = at;
  }
  async putReview(r: PlanroomReviewRecord): Promise<PinResult> {
    if (!this.prOpen(r.planroomId)) return { ok: false, reason: "gone" };
    const live = this.prVersionLive(r.planroomId, r.fileId, r.version);
    if (live !== "live") return { ok: false, reason: live };
    if (this.prReviews.some((x) => x.huddleId === r.huddleId && x.docId === r.docId)) throw new Error("UNIQUE constraint failed: planroom_reviews");
    this.prReviews.push(copy(r));
    return { ok: true };
  }
  async listReviewsOfHuddle(huddleId: string): Promise<PlanroomReviewRecord[]> {
    return this.prReviews.filter((r) => r.huddleId === huddleId).sort((a, b) => a.at - b.at || (a.docId < b.docId ? -1 : 1)).map(copy);
  }
  async listReviews(planroomId: string): Promise<PlanroomReviewRecord[]> {
    return this.prReviews.filter((r) => r.planroomId === planroomId).sort((a, b) => a.at - b.at || (a.docId < b.docId ? -1 : 1)).map(copy);
  }
  async addMarkupSet(m: PlanroomMarkupSetRecord, json: Uint8Array): Promise<MarkupSetResult> {
    if (!this.prOpen(m.planroomId)) return { ok: false, reason: "gone" };
    for (const prior of this.prSets.values()) if (prior.huddleId === m.huddleId && prior.round === m.round && prior.docId === m.docId) return { ok: true, set: copy(prior), created: false };
    if (this.prVersionLive(m.planroomId, m.fileId, m.version) === "missing") return { ok: false, reason: "missing" };
    this.blobs.set(markupSetBlobKey(m.planroomId, m.id), json);
    this.prSets.set(m.id, copy(m));
    return { ok: true, set: copy(m), created: true };
  }
  async listMarkupSets(planroomId: string): Promise<PlanroomMarkupSetRecord[]> {
    return [...this.prSets.values()].filter((m) => m.planroomId === planroomId).sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1)).map(copy);
  }
  async deleteMarkupSet(planroomId: string, id: string): Promise<boolean> {
    const m = this.prSets.get(id);
    if (!m || m.planroomId !== planroomId) return false;
    this.prSets.delete(id);
    this.blobs.delete(markupSetBlobKey(planroomId, id));
    return true;
  }

  async applyRetention(planroomId: string, now: number): Promise<{ removed: { fileId: string; version: number }[]; released: string[] }> {
    const p = this.planrooms.get(planroomId);
    if (!p || p.state !== "open") return { removed: [], released: [] };
    const pins = new Set<string>();
    for (const s of this.prShares.values()) if (s.planroomId === planroomId && shareIsLive(s, now)) pins.add(`${s.fileId}@${s.version}`);
    for (const m of this.prSets.values()) if (m.planroomId === planroomId) pins.add(`${m.fileId}@${m.version}`);
    for (const r of this.prReviews) {
      const h = this.huddles.get(r.huddleId);
      if (r.planroomId === planroomId && h && h.state !== "purged") pins.add(`${r.fileId}@${r.version}`);
    }
    const list = this.prVersionList(planroomId);
    const victims = retentionVictims(p, [...this.prFileMap(planroomId).values()], list, (f, v) => pins.has(`${f}@${v}`), now);
    const hashes: string[] = [];
    for (const v of victims) {
      const rec = list.find((x) => x.fileId === v.fileId && x.version === v.version)!;
      rec.removedAt = now;
      hashes.push(rec.pdfHash);
    }
    return { removed: victims, released: this.prRelease(hashes) };
  }

  async deletePlanroom(planroomId: string, at: number, by: string): Promise<string[] | null> {
    const p = this.planrooms.get(planroomId);
    if (!p || p.state !== "open") return null;
    const hashes = this.prVersionList(planroomId).filter((v) => v.removedAt === undefined).map((v) => v.pdfHash);
    this.prVersions.delete(planroomId);
    this.prFiles.delete(planroomId);
    this.prFolders.delete(planroomId);
    this.prInvites.delete(planroomId);
    for (const [id, s] of [...this.prShares]) if (s.planroomId === planroomId) this.prShares.delete(id);
    for (const [id, m] of [...this.prSets]) if (m.planroomId === planroomId) this.prSets.delete(id);
    for (let i = this.prReviews.length - 1; i >= 0; i--) if (this.prReviews[i]!.planroomId === planroomId) this.prReviews.splice(i, 1);
    for (const map of [this.snapshots, this.logs, this.draftLogs, this.draftStates, this.chat] as Map<string, unknown>[]) {
      for (const room of [...map.keys()]) if (isRoomOfPlanroom(room, planroomId)) map.delete(room);
    }
    for (const key of [...this.blobs.keys()]) if (key.startsWith(planroomBlobPrefix(planroomId))) this.blobs.delete(key);
    const released = this.prRelease(hashes);
    this.planrooms.set(planroomId, planroomTombstoneOf(p, at));
    this.prEvents.set(planroomId, [{ planroomId, at, who: by, what: "delete", detail: JSON.stringify({ released: released.length }) }]);
    return released;
  }

  /* ── Room & Huddle Chat ───────────────────────────────────────────────── */

  async appendChatMessage(msg: ChatMessage): Promise<void> {
    const list = this.chat.get(msg.room) ?? [];
    if (list.some((m) => m.id === msg.id)) return;
    list.push(copy(msg));
    list.sort((a, b) => a.at - b.at);
    this.chat.set(msg.room, list);
  }

  async listChatMessages(
    room: string,
    opts?: { before?: number; limit?: number },
  ): Promise<{ messages: ChatMessage[]; hasMore: boolean }> {
    const limit = Math.max(1, Math.min(opts?.limit ?? 100, CHAT_PAGE_MAX));
    const list = this.chat.get(room) ?? [];
    const filtered = opts?.before !== undefined ? list.filter((m) => m.at < opts.before!) : list;
    const hasMore = filtered.length > limit;
    const messages = (hasMore ? filtered.slice(filtered.length - limit) : filtered).map(copy);
    return { messages, hasMore };
  }

  async deleteRoomChat(room: string): Promise<void> {
    this.chat.delete(room);
  }
}
