/**
 * Chunked / resumable large-file upload service (`/uploads*`).
 *
 * Stages bytes on disk under `<dataDir>/uploads/<uploadId>.part` alongside a
 * metadata sidecar so multi-hundred-MB drawings/XREFs can resume after flaky
 * jobsite connections and commit atomically into Huddles, Plan Rooms, or Draft Spaces.
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import type { DraftSpaceService } from "./draftSpaces.ts";
import type { HuddleService } from "./huddles.ts";
import type { PlanroomService } from "./planrooms.ts";
import { json, readBody } from "./routes/httpUtils.ts";

export const DEFAULT_CHUNK_BYTES = 4 * 1024 * 1024;
export const MAX_CHUNK_BYTES = 8 * 1024 * 1024;
const SESSION_TTL_MS = 24 * 60 * 60_000;
const UPLOAD_ID_RE = /^upl_[a-f0-9]{20}$/;

export type UploadTarget = "huddle" | "planroom" | "planroom-checkin" | "draft-asset" | "mail-share";

interface MailShareMeta {
  shareId: string;
  name: string;
  contentType: string;
  sha256: string;
  sizeBytes: number;
  createdAt: number;
  expiresAt: number;
}

interface UploadSession {
  uploadId: string;
  target: UploadTarget;
  targetId: string;
  docId?: string;
  fileId?: string;
  folder?: string | null;
  name?: string;
  pages?: string | null;
  note?: string | null;
  contentType?: string | null;
  totalBytes: number;
  sha256: string;
  offset: number;
  ticketHash: string;
  createdAt: number;
  expiresAt: number;
}

export interface MailShareSummary {
  shareId: string;
  name: string;
  contentType: string;
  sha256: string;
  sizeBytes: number;
  createdAt: number;
  expiresAt: number;
}

export interface UploadServiceDeps {
  dataDir: string;
  publicUrl?: string | null;
  maxPdfMb: number;
  checkStorageQuota: (incomingBytes: number) => string | null | Promise<string | null>;
  huddles: HuddleService;
  planrooms: PlanroomService;
  draftSpaces: DraftSpaceService;
  onPlanroomCheckin?: (target: string) => void;
  authorizeMailShare?: (req: IncomingMessage) => boolean;
  disabledServiceForTarget?: (target: UploadTarget) => string | null;
}

export interface ActiveUploadSummary {
  uploadId: string;
  target: UploadTarget;
  targetId: string;
  name: string | null;
  offset: number;
  totalBytes: number;
  createdAt: number;
  expiresAt: number;
}

export interface UploadService {
  handleHttp(req: IncomingMessage, res: ServerResponse, url: URL): boolean;
  sweep(nowMs?: number): number;
  listActive(nowMs?: number): ActiveUploadSummary[];
  abort(uploadId: string): boolean;
  listMailShares(nowMs?: number): MailShareSummary[];
  revokeMailShare(shareId: string): boolean;
}

function hashTicket(authHeader: string | undefined): string | null {
  if (!authHeader || !authHeader.startsWith("Bearer ")) return null;
  const tok = authHeader.slice(7).trim();
  if (!tok) return null;
  return createHash("sha256").update(tok, "utf8").digest("hex");
}

function hashesEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
}

function parseStartOffset(req: IncomingMessage): number | null {
  const xOff = req.headers["x-upload-offset"];
  if (typeof xOff === "string" && /^\d+$/.test(xOff.trim())) {
    return Number(xOff.trim());
  }
  const cr = req.headers["content-range"];
  if (typeof cr === "string") {
    const m = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(cr.trim());
    if (m) return Number(m[1]);
  }
  return null;
}

function readChunkCapped(
  req: IncomingMessage,
  maxBytes: number,
  cb: (err: { status: number; reason: string } | null, buf?: Buffer) => void,
): void {
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > maxBytes) {
    req.resume();
    return cb({ status: 413, reason: `chunk exceeds ${Math.round(maxBytes / 1048576)} MB limit` });
  }
  const chunks: Buffer[] = [];
  let total = 0;
  let done = false;
  req.on("data", (c: Buffer) => {
    if (done) return;
    total += c.byteLength;
    if (total > maxBytes) {
      done = true;
      chunks.length = 0;
      req.resume();
      cb({ status: 413, reason: `chunk exceeds ${Math.round(maxBytes / 1048576)} MB limit` });
      return;
    }
    chunks.push(c);
  });
  req.on("end", () => {
    if (done) return;
    done = true;
    cb(null, Buffer.concat(chunks, total));
  });
  req.on("error", () => {
    if (done) return;
    done = true;
    cb({ status: 400, reason: "chunk stream interrupted" });
  });
}

export function createUploadService(deps: UploadServiceDeps): UploadService {
  const stageDir = join(deps.dataDir, "uploads");
  const mailShareDir = join(deps.dataDir, "mail-shares");
  const sessions = new Map<string, UploadSession>();

  const partPath = (id: string) => join(stageDir, `${id}.part`);
  const metaPath = (id: string) => join(stageDir, `${id}.meta.json`);
  const shareBlobPath = (id: string) => join(mailShareDir, `${id}.bin`);
  const shareMetaPath = (id: string) => join(mailShareDir, `${id}.meta.json`);

  const saveMeta = (s: UploadSession) => {
    mkdirSync(stageDir, { recursive: true });
    writeFileSync(metaPath(s.uploadId), JSON.stringify(s), { mode: 0o600 });
  };

  const removeSession = (id: string) => {
    sessions.delete(id);
    for (const p of [partPath(id), metaPath(id)]) {
      try {
        unlinkSync(p);
      } catch {
        /* ignore ENOENT */
      }
    }
  };

  // Reload any unfinished upload sessions left from before a restart.
  if (existsSync(stageDir)) {
    try {
      for (const f of readdirSync(stageDir)) {
        if (!f.endsWith(".meta.json")) continue;
        try {
          const parsed = JSON.parse(readFileSync(join(stageDir, f), "utf8")) as UploadSession;
          if (!UPLOAD_ID_RE.test(parsed.uploadId) || parsed.expiresAt <= Date.now()) {
            removeSession(parsed.uploadId);
            continue;
          }
          const actualOffset = existsSync(partPath(parsed.uploadId)) ? statSync(partPath(parsed.uploadId)).size : 0;
          parsed.offset = actualOffset;
          sessions.set(parsed.uploadId, parsed);
        } catch {
          try {
            unlinkSync(join(stageDir, f));
          } catch {
            /* ignore */
          }
        }
      }
    } catch {
      /* ignore */
    }
  }

  function sweep(nowMs = Date.now()): number {
    let removed = 0;
    for (const [id, s] of sessions) {
      if (s.expiresAt <= nowMs) {
        removeSession(id);
        removed += 1;
      }
    }
    if (existsSync(mailShareDir)) {
      try {
        for (const f of readdirSync(mailShareDir)) {
          if (!f.endsWith(".meta.json")) continue;
          const sid = f.slice(0, -".meta.json".length);
          if (!/^ms_[a-f0-9]{20}$/.test(sid)) continue;
          try {
            const meta = JSON.parse(readFileSync(join(mailShareDir, f), "utf8")) as MailShareMeta;
            if (meta.expiresAt <= nowMs) {
              try { unlinkSync(shareMetaPath(sid)); } catch { /* ignore */ }
              try { unlinkSync(shareBlobPath(sid)); } catch { /* ignore */ }
              removed += 1;
            }
          } catch {
            try { unlinkSync(join(mailShareDir, f)); } catch { /* ignore */ }
          }
        }
      } catch {
        /* ignore */
      }
    }
    return removed;
  }

  function listActive(nowMs = Date.now()): ActiveUploadSummary[] {
    sweep(nowMs);
    return [...sessions.values()]
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((s) => ({
        uploadId: s.uploadId,
        target: s.target,
        targetId: s.targetId,
        name: s.name ?? null,
        offset: s.offset,
        totalBytes: s.totalBytes,
        createdAt: s.createdAt,
        expiresAt: s.expiresAt,
      }));
  }

  function abort(uploadId: string): boolean {
    if (!UPLOAD_ID_RE.test(uploadId)) return false;
    if (!sessions.has(uploadId)) return false;
    removeSession(uploadId);
    return true;
  }

  function listMailShares(nowMs = Date.now()): MailShareSummary[] {
    sweep(nowMs);
    if (!existsSync(mailShareDir)) return [];
    const out: MailShareSummary[] = [];
    try {
      for (const f of readdirSync(mailShareDir)) {
        if (!f.endsWith(".meta.json")) continue;
        const sid = f.slice(0, -".meta.json".length);
        if (!/^ms_[a-f0-9]{20}$/.test(sid)) continue;
        try {
          const meta = JSON.parse(readFileSync(join(mailShareDir, f), "utf8")) as MailShareMeta;
          if (meta.expiresAt <= nowMs) continue;
          out.push({
            shareId: meta.shareId,
            name: meta.name,
            contentType: meta.contentType,
            sha256: meta.sha256,
            sizeBytes: meta.sizeBytes,
            createdAt: meta.createdAt,
            expiresAt: meta.expiresAt,
          });
        } catch {
          /* ignore unreadable metadata */
        }
      }
    } catch {
      /* ignore */
    }
    return out.sort((a, b) => b.createdAt - a.createdAt);
  }

  function revokeMailShare(shareId: string): boolean {
    if (!/^ms_[a-f0-9]{20}$/.test(shareId)) return false;
    const mp = shareMetaPath(shareId);
    const bp = shareBlobPath(shareId);
    const hadMeta = existsSync(mp);
    const hadBlob = existsSync(bp);
    if (!hadMeta && !hadBlob) return false;
    try { unlinkSync(mp); } catch { /* ignore ENOENT */ }
    try { unlinkSync(bp); } catch { /* ignore ENOENT */ }
    return true;
  }

  function authorize(req: IncomingMessage, res: ServerResponse, uploadId: string): UploadSession | null {
    const s = sessions.get(uploadId);
    if (!s || s.expiresAt <= Date.now()) {
      if (s) removeSession(uploadId);
      json(res, 404, { reason: "upload session not found or expired" });
      return null;
    }
    const provided = hashTicket(req.headers.authorization);
    if (!provided || !hashesEqual(provided, s.ticketHash)) {
      json(res, 401, { reason: "unauthorized" });
      return null;
    }
    return s;
  }

  function handleHttp(req: IncomingMessage, res: ServerResponse, url: URL): boolean {
    const p = url.pathname;
    if (p.startsWith("/mail-shares/") && req.method === "GET") {
      const disabledSvc = deps.disabledServiceForTarget?.("mail-share");
      if (disabledSvc) {
        json(res, 503, { error: "service disabled", service: disabledSvc });
        return true;
      }
      const shareId = p.slice("/mail-shares/".length).trim();
      if (!/^ms_[a-f0-9]{20}$/.test(shareId)) {
        json(res, 404, { reason: "share not found" });
        return true;
      }
      const mp = shareMetaPath(shareId);
      const bp = shareBlobPath(shareId);
      if (!existsSync(mp) || !existsSync(bp)) {
        json(res, 404, { reason: "share not found" });
        return true;
      }
      let meta: MailShareMeta;
      try {
        meta = JSON.parse(readFileSync(mp, "utf8")) as MailShareMeta;
      } catch {
        json(res, 500, { reason: "corrupt share metadata" });
        return true;
      }
      if (meta.expiresAt <= Date.now()) {
        try {
          unlinkSync(mp);
        } catch {
          /* ignore */
        }
        try {
          unlinkSync(bp);
        } catch {
          /* ignore */
        }
        json(res, 410, { reason: "share link expired" });
        return true;
      }
      const data = readFileSync(bp);
      const safeName = meta.name.replace(/[\r\n"\\]/g, "_").trim() || "attachment";
      res.writeHead(200, {
        "content-type": meta.contentType || "application/octet-stream",
        "content-length": String(data.byteLength),
        "content-disposition": `attachment; filename="${safeName}"`,
        "x-content-type-options": "nosniff",
        "cache-control": "private, max-age=300",
        etag: `"${meta.sha256}"`,
      });
      res.end(data);
      return true;
    }
    if (p !== "/uploads" && !p.startsWith("/uploads/")) return false;

    res.setHeader("access-control-allow-origin", "*");
    res.setHeader("vary", "origin");
    res.setHeader("access-control-expose-headers", "x-upload-offset");
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "access-control-allow-methods": "GET, POST, PATCH, DELETE, OPTIONS",
        "access-control-allow-headers": "authorization, content-type, content-range, x-upload-offset",
        "access-control-max-age": "600",
        "content-length": "0",
      });
      res.end();
      return true;
    }

    if (p === "/uploads") {
      if (req.method !== "POST") {
        json(res, 405, { reason: "method not allowed" });
        return true;
      }
      const ticketHash = hashTicket(req.headers.authorization);
      if (!ticketHash) {
        json(res, 401, { reason: "bearer ticket required" });
        return true;
      }
      readBody(req, res, (body) => {
        void (async () => {
          const b = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
          const target = b.target;
          const targetId = typeof b.targetId === "string" ? b.targetId.trim() : "";
          const sha256 = typeof b.sha256 === "string" ? b.sha256.trim().toLowerCase() : "";
          const totalBytes = typeof b.totalBytes === "number" ? Math.floor(b.totalBytes) : -1;

          if (
            target !== "huddle" &&
            target !== "planroom" &&
            target !== "planroom-checkin" &&
            target !== "draft-asset" &&
            target !== "mail-share"
          ) {
            return json(res, 400, { reason: "valid target required (huddle | planroom | planroom-checkin | draft-asset | mail-share)" });
          }
          const disabledSvc = deps.disabledServiceForTarget?.(target);
          if (disabledSvc) {
            return json(res, 503, { error: "service disabled", service: disabledSvc });
          }
          if (target === "mail-share" && !(deps.authorizeMailShare ? deps.authorizeMailShare(req) : false)) {
            return json(res, 401, { reason: "valid session or admin bearer required for mail-share" });
          }
          if (target !== "mail-share" && !targetId) return json(res, 400, { reason: "targetId required" });
          if (!/^[a-f0-9]{64}$/.test(sha256)) return json(res, 400, { reason: "valid 64-hex sha256 required" });
          if (!Number.isFinite(totalBytes) || totalBytes <= 0) return json(res, 400, { reason: "positive totalBytes required" });

          const capBytes = deps.maxPdfMb * 1024 * 1024;
          if (totalBytes > capBytes) {
            return json(res, 413, { reason: `larger than this server accepts (${deps.maxPdfMb} MB)` });
          }
          const quotaMsg = await deps.checkStorageQuota(totalBytes);
          if (quotaMsg) return json(res, 413, { reason: quotaMsg });

          if (target === "huddle" && (typeof b.docId !== "string" || !b.docId.trim())) {
            return json(res, 400, { reason: "docId required for huddle target" });
          }
          if (target === "planroom-checkin" && (typeof b.fileId !== "string" || !b.fileId.trim())) {
            return json(res, 400, { reason: "fileId required for planroom-checkin target" });
          }

          const now = Date.now();
          const uploadId = `upl_${randomBytes(10).toString("hex")}`;
          const session: UploadSession = {
            uploadId,
            target,
            targetId,
            ...(typeof b.docId === "string" ? { docId: b.docId.trim() } : {}),
            ...(typeof b.fileId === "string" ? { fileId: b.fileId.trim() } : {}),
            folder: typeof b.folder === "string" ? b.folder : null,
            ...(typeof b.name === "string" ? { name: b.name } : {}),
            pages: typeof b.pages === "string" || typeof b.pages === "number" ? String(b.pages) : null,
            note: typeof b.note === "string" ? b.note : null,
            contentType: typeof b.contentType === "string" ? b.contentType : null,
            totalBytes,
            sha256,
            offset: 0,
            ticketHash,
            createdAt: now,
            expiresAt: now + SESSION_TTL_MS,
          };
          mkdirSync(stageDir, { recursive: true });
          writeFileSync(partPath(uploadId), Buffer.alloc(0), { mode: 0o600 });
          saveMeta(session);
          sessions.set(uploadId, session);

          return json(res, 201, {
            uploadId,
            chunkSize: DEFAULT_CHUNK_BYTES,
            maxChunkBytes: MAX_CHUNK_BYTES,
            offset: 0,
            totalBytes,
            expiresAt: session.expiresAt,
          });
        })().catch(() => {
          if (!res.headersSent) json(res, 500, { reason: "could not start upload" });
        });
      });
      return true;
    }

    const m = /^\/uploads\/(upl_[a-f0-9]{20})(\/commit)?$/.exec(p);
    if (!m) {
      json(res, 404, { reason: "not found" });
      return true;
    }
    const uploadId = m[1]!;
    const isCommit = Boolean(m[2]);

    if (!isCommit && req.method === "GET") {
      const s = authorize(req, res, uploadId);
      if (!s) return true;
      res.setHeader("x-upload-offset", String(s.offset));
      json(res, 200, {
        uploadId: s.uploadId,
        offset: s.offset,
        totalBytes: s.totalBytes,
        complete: s.offset === s.totalBytes,
        expiresAt: s.expiresAt,
      });
      return true;
    }

    if (!isCommit && req.method === "DELETE") {
      const s = authorize(req, res, uploadId);
      if (!s) return true;
      removeSession(s.uploadId);
      json(res, 200, { ok: true, uploadId: s.uploadId });
      return true;
    }

    if (!isCommit && req.method === "PATCH") {
      const s = authorize(req, res, uploadId);
      if (!s) return true;
      const start = parseStartOffset(req);
      if (start === null) {
        req.resume();
        json(res, 400, { reason: "X-Upload-Offset or Content-Range header required" });
        return true;
      }
      if (start !== s.offset) {
        req.resume();
        res.setHeader("x-upload-offset", String(s.offset));
        json(res, 409, { reason: "offset mismatch", expectedOffset: s.offset });
        return true;
      }
      readChunkCapped(req, MAX_CHUNK_BYTES, (err, buf) => {
        if (err || !buf) return json(res, err?.status ?? 400, { reason: err?.reason ?? "chunk failed" });
        if (s.offset + buf.byteLength > s.totalBytes) {
          return json(res, 413, { reason: `chunk exceeds declared totalBytes (${s.totalBytes})` });
        }
        try {
          appendFileSync(partPath(s.uploadId), buf);
          s.offset += buf.byteLength;
          saveMeta(s);
          res.setHeader("x-upload-offset", String(s.offset));
          return json(res, 200, { uploadId: s.uploadId, offset: s.offset, totalBytes: s.totalBytes });
        } catch {
          return json(res, 500, { reason: "could not append chunk" });
        }
      });
      return true;
    }

    if (isCommit && req.method === "POST") {
      const s = authorize(req, res, uploadId);
      if (!s) return true;
      const disabledSvc = deps.disabledServiceForTarget?.(s.target);
      if (disabledSvc) {
        json(res, 503, { error: "service disabled", service: disabledSvc });
        return true;
      }
      if (s.offset !== s.totalBytes) {
        json(res, 400, { reason: `upload incomplete (${s.offset}/${s.totalBytes} bytes)`, expectedOffset: s.offset });
        return true;
      }
      const authorization = req.headers.authorization;
      void (async () => {
        let bytes: Uint8Array;
        try {
          bytes = new Uint8Array(readFileSync(partPath(s.uploadId)));
        } catch {
          return json(res, 500, { reason: "staged upload missing" });
        }
        const actualSha = createHash("sha256").update(bytes).digest("hex");
        if (actualSha !== s.sha256) {
          removeSession(s.uploadId);
          return json(res, 422, { reason: "sha256 mismatch — nothing was stored" });
        }

        let result: { status: number; body: unknown };
        if (s.target === "huddle") {
          result = await deps.huddles.putDocument({
            huddleId: s.targetId,
            docId: s.docId!,
            name: s.name ?? "",
            pages: s.pages ?? null,
            bytes,
            sha256: actualSha,
            authorization,
          });
        } else if (s.target === "planroom") {
          result = await deps.planrooms.addFile({
            planroomId: s.targetId,
            folder: s.folder ?? null,
            name: s.name ?? null,
            claimedSha256: s.sha256,
            note: s.note ?? null,
            bytes,
            sha256: actualSha,
            authorization,
          });
        } else if (s.target === "planroom-checkin") {
          result = await deps.planrooms.checkin({
            planroomId: s.targetId,
            fileId: s.fileId!,
            claimedSha256: s.sha256,
            note: s.note ?? null,
            bytes,
            sha256: actualSha,
            authorization,
          });
          if (result.status < 300) deps.onPlanroomCheckin?.(`${s.targetId}/${s.fileId}`);
        } else if (s.target === "mail-share") {
          mkdirSync(mailShareDir, { recursive: true });
          const shareId = `ms_${randomBytes(10).toString("hex")}`;
          const nowMs = Date.now();
          const expiresAt = nowMs + 14 * 24 * 60 * 60_000;
          const meta: MailShareMeta = {
            shareId,
            name: (s.name ?? "attachment").replace(/[\r\n\0]+/g, " ").trim() || "attachment",
            contentType: s.contentType ?? "application/octet-stream",
            sha256: actualSha,
            sizeBytes: bytes.byteLength,
            createdAt: nowMs,
            expiresAt,
          };
          writeFileSync(shareBlobPath(shareId), bytes, { mode: 0o600 });
          writeFileSync(shareMetaPath(shareId), JSON.stringify(meta), { mode: 0o600 });
          const reqHost = typeof req.headers.host === "string" && req.headers.host.trim() ? req.headers.host.trim() : "localhost";
          const base = (deps.publicUrl || `http://${reqHost}`).replace(/\/+$/, "");
          const downloadUrl = `${base}/mail-shares/${shareId}`;
          result = {
            status: 201,
            body: {
              shareId,
              name: meta.name,
              sha256: meta.sha256,
              sizeBytes: meta.sizeBytes,
              contentType: meta.contentType,
              downloadUrl,
              openUrl: downloadUrl,
              expiresAt,
            },
          };
        } else {
          result = await deps.draftSpaces.putAsset({
            spaceId: s.targetId,
            name: s.name ?? null,
            claimedSha256: s.sha256,
            contentType: s.contentType ?? null,
            bytes,
            sha256: actualSha,
            authorization,
          });
        }
        removeSession(s.uploadId);
        return json(res, result.status, result.body);
      })().catch(() => {
        if (!res.headersSent) json(res, 500, { reason: "commit failed" });
      });
      return true;
    }

    json(res, 405, { reason: "method not allowed" });
    return true;
  }

  return { handleHttp, sweep, listActive, abort, listMailShares, revokeMailShare };
}
