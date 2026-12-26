/**
 * Read-only CalDAV (`/caldav/`), CardDAV (`/carddav/`), and `GET /me/spaces`
 * endpoints so Amalgative Mail's native `lm-caldav` / `lm-carddav` sync clients
 * and attachment-saving / offload pickers work out of the box.
 */

import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isAdmin, json, serviceDisabled, type HttpCtx } from "./httpUtils.ts";

function xmlEscape(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function icalEscape(s: string): string {
  return s
    .replace(/\\/g, "\\\\")
    .replace(/\r?\n/g, "\\n")
    .replace(/,/g, "\\,")
    .replace(/;/g, "\\;");
}

function vcardEscape(s: string): string {
  return s
    .replace(/\\/g, "\\\\")
    .replace(/\r?\n/g, "\\n")
    .replace(/,/g, "\\,")
    .replace(/;/g, "\\;");
}

function formatIcalUtc(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
}

function etagFor(content: string): string {
  return `"${createHash("sha256").update(content, "utf8").digest("hex").slice(0, 16)}"`;
}

function authenticate(req: IncomingMessage, ctx: HttpCtx): { identity: string; isAdmin: boolean } | null {
  if (isAdmin(req, ctx)) return { identity: "admin", isAdmin: true };
  const hdr = req.headers.authorization;
  if (!hdr) return null;
  let token = "";
  const bearerMatch = /^Bearer\s+(.+)$/i.exec(hdr.trim());
  if (bearerMatch) {
    token = bearerMatch[1]!.trim();
  } else {
    const basicMatch = /^Basic\s+(.+)$/i.exec(hdr.trim());
    if (basicMatch) {
      const decoded = Buffer.from(basicMatch[1]!.trim(), "base64").toString("utf8");
      const sep = decoded.indexOf(":");
      if (sep >= 0) {
        const user = decoded.slice(0, sep);
        const pass = decoded.slice(sep + 1);
        token = pass.startsWith("ams_") ? pass : user.startsWith("ams_") ? user : "";
      }
    }
  }
  if (!token.startsWith("ams_")) return null;
  const sv = ctx.auth.verifySession(token);
  if (sv.kind !== "valid") return null;
  if (ctx.config.allowlistOnly && !ctx.store.getMember(sv.session.identity)) return null;
  return { identity: sv.session.identity, isAdmin: false };
}

interface DavResource {
  href: string;
  etag: string;
  contentType: string;
  body: string;
  displayName: string;
}

function parseSequenceDate(val: unknown): { allDay: boolean; ms: number; dateStr?: string } | null {
  if (typeof val === "string") {
    const trimmed = val.trim();
    const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
    if (dateOnly) {
      const y = Number(dateOnly[1]);
      const m = Number(dateOnly[2]);
      const d = Number(dateOnly[3]);
      if (m >= 1 && m <= 12 && d >= 1 && d <= 31) {
        return { allDay: true, ms: Date.UTC(y, m - 1, d), dateStr: `${dateOnly[1]}${dateOnly[2]}${dateOnly[3]}` };
      }
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed) && parsed > 946684800000) {
      return { allDay: false, ms: parsed };
    }
    return null;
  }
  if (typeof val === "number" && Number.isFinite(val) && val > 946684800000) {
    return { allDay: false, ms: val };
  }
  return null;
}

function nextIcalDate(dateStr: string): string {
  const y = Number(dateStr.slice(0, 4));
  const m = Number(dateStr.slice(4, 6));
  const d = Number(dateStr.slice(6, 8));
  const dt = new Date(Date.UTC(y, m - 1, d + 1));
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${dt.getUTCFullYear()}${pad(dt.getUTCMonth() + 1)}${pad(dt.getUTCDate())}`;
}

function recordSlug(s: string): string {
  return s.replace(/[^a-zA-Z0-9._-]/g, "_");
}

function parseYmd(val: unknown): string | null {
  if (typeof val !== "string") return null;
  const trimmed = val.trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (!m) return null;
  const mo = Number(m[2]);
  const dy = Number(m[3]);
  if (mo < 1 || mo > 12 || dy < 1 || dy > 31) return null;
  return `${m[1]}${m[2]}${m[3]}`;
}

function compareRecordEnvelopes(a: Record<string, unknown>, b: Record<string, unknown>): number {
  const ca = typeof a.clock === "number" ? a.clock : 0;
  const cb = typeof b.clock === "number" ? b.clock : 0;
  if (ca !== cb) return ca - cb;
  const da = typeof a.device === "string" ? a.device : "";
  const db = typeof b.device === "string" ? b.device : "";
  return da < db ? -1 : da > db ? 1 : 0;
}

interface ProjectedRecordContact {
  id: string;
  name: string;
  company: string;
  trade: string;
  phone: string;
  email: string;
  address: string;
  ccb: string;
}

function projectRecordContacts(events: readonly Record<string, unknown>[]): ProjectedRecordContact[] {
  const map = new Map<string, ProjectedRecordContact>();
  const ordered = [...events].sort(compareRecordEnvelopes);
  for (const ev of ordered) {
    const type = typeof ev.type === "string" ? ev.type : "";
    if (type !== "contact.added" && type !== "contact.updated") continue;
    const payload = ev.payload && typeof ev.payload === "object" && !Array.isArray(ev.payload)
      ? (ev.payload as Record<string, unknown>)
      : null;
    if (!payload || typeof payload.contact !== "string" || !payload.contact.trim()) continue;
    const id = payload.contact;
    if (type === "contact.added") {
      if (map.has(id)) continue;
      map.set(id, {
        id,
        name: typeof payload.name === "string" ? payload.name : id,
        company: typeof payload.company === "string" ? payload.company : "",
        trade: typeof payload.trade === "string" ? payload.trade : "",
        phone: typeof payload.phone === "string" ? payload.phone : "",
        email: typeof payload.email === "string" ? payload.email : "",
        address: typeof payload.address === "string" ? payload.address : "",
        ccb: typeof payload.ccb === "string" ? payload.ccb : "",
      });
    } else {
      const existing = map.get(id);
      if (!existing) continue;
      for (const k of ["name", "company", "trade", "phone", "email", "address", "ccb"] as const) {
        if (typeof payload[k] === "string") {
          existing[k] = payload[k] as string;
        }
      }
    }
  }
  return [...map.values()].sort((a, b) => a.name.localeCompare(b.name));
}

async function buildCalendarResources(ctx: HttpCtx): Promise<DavResource[]> {
  const out: DavResource[] = [];
  const huddles = await ctx.store.listHuddles();
  for (const h of huddles) {
    if (h.state === "purged") continue;
    const startMs = h.purgeAt ?? h.createdAt;
    const endMs = startMs + 60 * 60_000;
    const uid = `amalgative-huddle-${h.id}@amalgative`;
    const summary = h.purgeAt ? `Huddle purge: ${h.title}` : `Huddle: ${h.title}`;
    const body = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//Amalgative Server//CalDAV//EN",
      "BEGIN:VEVENT",
      `UID:${uid}`,
      `DTSTAMP:${formatIcalUtc(h.updatedAt ?? h.createdAt)}`,
      `DTSTART:${formatIcalUtc(startMs)}`,
      `DTEND:${formatIcalUtc(endMs)}`,
      `SUMMARY:${icalEscape(summary)}`,
      `DESCRIPTION:${icalEscape(`State: ${h.state}, Host: ${h.host}`)}`,
      "END:VEVENT",
      "END:VCALENDAR",
      "",
    ].join("\r\n");
    out.push({
      href: `/caldav/team/${encodeURIComponent(uid)}.ics`,
      etag: etagFor(body),
      contentType: "text/calendar; charset=utf-8",
      body,
      displayName: summary,
    });
  }

  const signReqs = ctx.store.listSignRequests(200);
  for (const sr of signReqs) {
    let title = `Signing request ${sr.id}`;
    let status = sr.status;
    let dueMs = sr.updatedAt;
    try {
      const env = JSON.parse(sr.envelopeJson) as { title?: string; status?: string; expiresAt?: number };
      if (env.title) title = `Sign: ${env.title}`;
      if (env.status) status = env.status;
      if (typeof env.expiresAt === "number" && env.expiresAt > 0) dueMs = env.expiresAt;
    } catch {
      /* keep fallback */
    }
    const uid = `amalgative-sign-${sr.id}@amalgative`;
    const body = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//Amalgative Server//CalDAV//EN",
      "BEGIN:VEVENT",
      `UID:${uid}`,
      `DTSTAMP:${formatIcalUtc(sr.updatedAt)}`,
      `DTSTART:${formatIcalUtc(dueMs)}`,
      `DTEND:${formatIcalUtc(dueMs + 30 * 60_000)}`,
      `SUMMARY:${icalEscape(title)}`,
      `DESCRIPTION:${icalEscape(`Signing envelope status: ${status}`)}`,
      "END:VEVENT",
      "END:VCALENDAR",
      "",
    ].join("\r\n");
    out.push({
      href: `/caldav/team/${encodeURIComponent(uid)}.ics`,
      etag: etagFor(body),
      contentType: "text/calendar; charset=utf-8",
      body,
      displayName: title,
    });
  }

  // Export Sequence schedule milestones and deadlines from persisted sheet snapshots
  const MAX_SEQ_EVENTS = 200;
  let seqCount = 0;
  const sheetRooms = ctx.store.listSheetRoomsSummary().slice(0, 50);
  for (const summary of sheetRooms) {
    if (seqCount >= MAX_SEQ_EVENTS) break;
    const snap = await ctx.store.loadSnapshot(summary.roomId);
    if (!snap?.sheet) continue;
    for (const [sheetId, sheetState] of Object.entries(snap.sheet)) {
      if (seqCount >= MAX_SEQ_EVENTS) break;
      let titleCol: string | null = null;
      let durationCol: string | null = null;
      let milestoneCol: string | null = null;

      // Collect candidate date columns in priority buckets so empty A5-derived
      // `system: "start"` / `system: "finish"` columns never shadow authored dates.
      const startDirect: string[] = [];
      const actualStart: string[] = [];
      const baselineStart: string[] = [];
      const finishDirect: string[] = [];
      const deadlineCols: string[] = [];
      const actualFinish: string[] = [];
      const baselineFinish: string[] = [];
      const constraintDateCols: string[] = [];
      const customDateCols: string[] = [];
      const assignedDateCols = new Set<string>();
      const pushUnique = (list: string[], cid: string): void => {
        if (!assignedDateCols.has(cid)) {
          assignedDateCols.add(cid);
          list.push(cid);
        }
      };

      for (const colOp of sheetState.columns ?? []) {
        if (!colOp.value || typeof colOp.value !== "object") continue;
        const v = colOp.value as { system?: unknown; name?: unknown; type?: unknown };
        const sys = typeof v.system === "string" ? v.system : "";
        const name = typeof v.name === "string" ? v.name.trim() : "";
        const colType = typeof v.type === "string" ? v.type.trim().toLowerCase() : "";
        const cid = colOp.columnId;
        if (!titleCol && (sys === "name" || sys === "task" || sys === "title" || /^(task|name|title|milestone|activity)$/i.test(name) || /^(name|title|task)$/i.test(cid))) {
          titleCol = cid;
        }
        if (!durationCol && (sys === "duration" || /^duration$/i.test(name) || /^duration$/i.test(cid))) {
          durationCol = cid;
        }
        if (!milestoneCol && (sys === "milestone" || /^milestone$/i.test(name) || /^milestone$/i.test(cid))) {
          milestoneCol = cid;
        }

        if (sys === "actualStart" || /^actual[\s_-]?start/i.test(name) || /^actual[\s_-]?start/i.test(cid)) {
          pushUnique(actualStart, cid);
        } else if (sys === "baselineStart" || /^baseline[\s_-]?start/i.test(name) || /^baseline[\s_-]?start/i.test(cid)) {
          pushUnique(baselineStart, cid);
        } else if (sys === "actualFinish" || /^actual[\s_-]?finish/i.test(name) || /^actual[\s_-]?finish/i.test(cid)) {
          pushUnique(actualFinish, cid);
        } else if (sys === "baselineFinish" || /^baseline[\s_-]?finish/i.test(name) || /^baseline[\s_-]?finish/i.test(cid)) {
          pushUnique(baselineFinish, cid);
        } else if (sys === "constraintDate" || /^constraint[\s_-]?date/i.test(name) || /^constraint[\s_-]?date/i.test(cid)) {
          pushUnique(constraintDateCols, cid);
        } else if (sys === "deadline" || /^(deadline|due|target)/i.test(name) || /^(deadline|due|target)/i.test(cid)) {
          pushUnique(deadlineCols, cid);
        } else if (sys === "start" || /^(start|begin)/i.test(name) || /^(start|begin)/i.test(cid)) {
          pushUnique(startDirect, cid);
        } else if (sys === "finish" || /^(finish|end)/i.test(name) || /^(finish|end)/i.test(cid)) {
          pushUnique(finishDirect, cid);
        } else if (colType === "date") {
          pushUnique(customDateCols, cid);
        }
      }
      // Fallback heuristics when column definitions are omitted
      if (!titleCol) {
        const c = sheetState.cells.find((x) => /^(name|title|task)$/i.test(x.columnId));
        if (c) titleCol = c.columnId;
      }
      if (assignedDateCols.size === 0) {
        for (const x of sheetState.cells) {
          const cid = x.columnId;
          if (/^actual[\s_-]?start/i.test(cid)) pushUnique(actualStart, cid);
          else if (/^baseline[\s_-]?start/i.test(cid)) pushUnique(baselineStart, cid);
          else if (/^actual[\s_-]?finish/i.test(cid)) pushUnique(actualFinish, cid);
          else if (/^baseline[\s_-]?finish/i.test(cid)) pushUnique(baselineFinish, cid);
          else if (/^constraint[\s_-]?date/i.test(cid)) pushUnique(constraintDateCols, cid);
          else if (/^(deadline|due|target)/i.test(cid)) pushUnique(deadlineCols, cid);
          else if (/^(start|begin)/i.test(cid)) pushUnique(startDirect, cid);
          else if (/^(finish|end)/i.test(cid)) pushUnique(finishDirect, cid);
        }
      }
      if (!durationCol) {
        const c = sheetState.cells.find((x) => /^duration$/i.test(x.columnId));
        if (c) durationCol = c.columnId;
      }
      if (!milestoneCol) {
        const c = sheetState.cells.find((x) => /^milestone$/i.test(x.columnId));
        if (c) milestoneCol = c.columnId;
      }

      const cellsByRow = new Map<string, Map<string, unknown>>();
      for (const cell of sheetState.cells) {
        let rm = cellsByRow.get(cell.rowId);
        if (!rm) {
          rm = new Map();
          cellsByRow.set(cell.rowId, rm);
        }
        rm.set(cell.columnId, cell.value);
      }

      const firstDate = (cols: string[], rm: Map<string, unknown>): { allDay: boolean; ms: number; dateStr?: string } | null => {
        for (const cid of cols) {
          const parsed = parseSequenceDate(rm.get(cid));
          if (parsed) return parsed;
        }
        return null;
      };

      for (const row of sheetState.rows) {
        if (seqCount >= MAX_SEQ_EVENTS) break;
        const rm = cellsByRow.get(row.rowId);
        if (!rm) continue;

        let startSource: "direct" | "actual" | "baseline" | null = null;
        let startParsed = firstDate(startDirect, rm);
        if (startParsed) startSource = "direct";
        else if ((startParsed = firstDate(actualStart, rm))) startSource = "actual";
        else if ((startParsed = firstDate(baselineStart, rm))) startSource = "baseline";

        const finishCandidates =
          startSource === "baseline"
            ? [...finishDirect, ...baselineFinish, ...deadlineCols, ...actualFinish, ...constraintDateCols]
            : startSource === "actual"
              ? [...finishDirect, ...actualFinish, ...deadlineCols, ...baselineFinish, ...constraintDateCols]
              : [...finishDirect, ...deadlineCols, ...actualFinish, ...baselineFinish, ...constraintDateCols];
        let finishParsed = firstDate(finishCandidates, rm);

        if (!startParsed && !finishParsed && customDateCols.length > 0) {
          const hits: Array<{ allDay: boolean; ms: number; dateStr?: string }> = [];
          for (const cid of customDateCols) {
            const parsed = parseSequenceDate(rm.get(cid));
            if (parsed) hits.push(parsed);
            if (hits.length >= 2) break;
          }
          if (hits.length === 1) {
            finishParsed = hits[0]!;
          } else if (hits.length >= 2 && hits[1]!.ms >= hits[0]!.ms) {
            startParsed = hits[0]!;
            finishParsed = hits[1]!;
          } else if (hits.length >= 2) {
            finishParsed = hits[0]!;
          }
        }
        if (!startParsed && !finishParsed) continue;
        // Clamp RFC 5545 DTEND >= DTSTART if mismatched authored columns invert dates.
        if (startParsed && finishParsed && finishParsed.ms < startParsed.ms) {
          finishParsed = startParsed;
        }

        const rawTitle = titleCol ? rm.get(titleCol) : null;
        const label = typeof rawTitle === "string" && rawTitle.trim() ? rawTitle.trim() : row.rowId;
        const durationVal = durationCol ? rm.get(durationCol) : undefined;
        const milestoneVal = milestoneCol ? rm.get(milestoneCol) : undefined;
        const isMilestone =
          milestoneVal === true ||
          durationVal === 0 ||
          (startParsed && finishParsed && startParsed.allDay && finishParsed.allDay && startParsed.dateStr === finishParsed.dateStr) ||
          (!startParsed && Boolean(finishParsed));

        const summaryText = `${isMilestone ? "Milestone" : "Schedule"}: ${label}`;
        const uidHash = createHash("sha256").update(`${summary.roomId}:${sheetId}:${row.rowId}`).digest("hex").slice(0, 16);
        const uid = `amalgative-seq-${uidHash}@amalgative`;

        let dtStartLine: string;
        let dtEndLine: string;
        if ((startParsed?.allDay ?? finishParsed?.allDay) === true) {
          const sDate = (startParsed ?? finishParsed)!.dateStr!;
          const eDate = (finishParsed ?? startParsed)!.dateStr!;
          dtStartLine = `DTSTART;VALUE=DATE:${isMilestone ? eDate : sDate}`;
          dtEndLine = `DTEND;VALUE=DATE:${nextIcalDate(eDate)}`;
        } else {
          const sMs = (startParsed ?? finishParsed)!.ms;
          const eMs = finishParsed && finishParsed.ms > sMs ? finishParsed.ms : sMs + 60 * 60_000;
          dtStartLine = `DTSTART:${formatIcalUtc(sMs)}`;
          dtEndLine = `DTEND:${formatIcalUtc(eMs)}`;
        }

        const body = [
          "BEGIN:VCALENDAR",
          "VERSION:2.0",
          "PRODID:-//Amalgative Server//CalDAV//EN",
          "BEGIN:VEVENT",
          `UID:${uid}`,
          `DTSTAMP:${formatIcalUtc(summary.updatedAt || Date.now())}`,
          dtStartLine,
          dtEndLine,
          `SUMMARY:${icalEscape(summaryText)}`,
          `DESCRIPTION:${icalEscape(`Sequence schedule (${summary.roomId} / ${sheetId})`)}`,
          "END:VEVENT",
          "END:VCALENDAR",
          "",
        ].join("\r\n");
        out.push({
          href: `/caldav/team/${encodeURIComponent(uid)}.ics`,
          etag: etagFor(body),
          contentType: "text/calendar; charset=utf-8",
          body,
          displayName: summaryText,
        });
        seqCount += 1;
      }
    }
  }

  // Export Amalgative Record statutory deadlines & escalations (matching dav-export.ts UID format)
  if (ctx.services.isEnabled("record")) {
    const recByUid = new Map<string, DavResource>();
    const makeAllDayResource = (opts: {
      uid: string;
      startDate: string;
      endDate?: string;
      summary: string;
      description: string;
      categories: string;
      stampMs: number;
    }): DavResource => {
      const eDate = opts.endDate && opts.endDate > opts.startDate ? opts.endDate : nextIcalDate(opts.startDate);
      const body = [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "PRODID:-//Amalgative LLC//Amalgative Record//EN",
        "BEGIN:VEVENT",
        `UID:${opts.uid}`,
        `DTSTAMP:${formatIcalUtc(opts.stampMs)}`,
        `DTSTART;VALUE=DATE:${opts.startDate}`,
        `DTEND;VALUE=DATE:${eDate}`,
        `SUMMARY:${icalEscape(opts.summary)}`,
        `DESCRIPTION:${icalEscape(opts.description)}`,
        `CATEGORIES:${opts.categories}`,
        "END:VEVENT",
        "END:VCALENDAR",
        "",
      ].join("\r\n");
      return {
        href: `/caldav/team/${encodeURIComponent(opts.uid)}.ics`,
        etag: etagFor(body),
        contentType: "text/calendar; charset=utf-8",
        body,
        displayName: opts.summary,
      };
    };

    const recWorkspaces = ctx.store.listRecordWorkspaces().slice(0, 50);
    for (const ws of recWorkspaces) {
      const ordered = ctx.store
        .listRecordEvents(ws.workspace, { limit: 2000 })
        .map((r) => r.event)
        .sort(compareRecordEnvelopes);
      const stampMs = ws.lastSyncedAt ?? Date.now();
      for (const ev of ordered) {
        const p = ev.payload && typeof ev.payload === "object" && !Array.isArray(ev.payload)
          ? (ev.payload as Record<string, unknown>)
          : null;
        if (!p) continue;
        const processName = typeof p.process === "string" && p.process.trim() ? p.process.trim() : (typeof ev.type === "string" ? ev.type : "record");
        const subj = typeof ev.subject === "string" && ev.subject.trim() ? ev.subject.trim() : ws.workspace;
        const title = typeof p.title === "string" && p.title.trim() ? p.title.trim() : `${processName} (${subj})`;

        const rawDeadline = p.deadline && typeof p.deadline === "object"
          ? (p.deadline as Record<string, unknown>).date
          : p.deadline ?? p.dueDate ?? p.due;
        const dDate = parseYmd(rawDeadline);
        if (dDate) {
          const uid = `amalgative-rec-deadline-${recordSlug(processName)}-${recordSlug(subj)}@amalgative`;
          const desc = [
            `Workspace: ${ws.workspace}`,
            `Process: ${processName}`,
            typeof p.action === "string" && p.action ? `Action: ${p.action}` : "",
            typeof p.authority === "string" && p.authority ? `Authority: ${p.authority}` : "",
          ].filter(Boolean).join("\n");
          recByUid.set(uid, makeAllDayResource({
            uid,
            startDate: dDate,
            summary: `[Deadline] ${title}`,
            description: desc,
            categories: "AMALGATIVE-RECORD,DEADLINE",
            stampMs,
          }));
        }

        const rawEsc = p.escalation && typeof p.escalation === "object"
          ? (p.escalation as Record<string, unknown>).date
          : p.escalation;
        const eDate = parseYmd(rawEsc);
        if (eDate) {
          const uid = `amalgative-rec-escalation-${recordSlug(processName)}-${recordSlug(subj)}@amalgative`;
          const desc = [
            `Workspace: ${ws.workspace}`,
            `Process: ${processName}`,
            typeof p.authority === "string" && p.authority ? `Authority: ${p.authority}` : "",
          ].filter(Boolean).join("\n");
          recByUid.set(uid, makeAllDayResource({
            uid,
            startDate: eDate,
            summary: `[Chase] ${title}`,
            description: desc,
            categories: "AMALGATIVE-RECORD,ESCALATION",
            stampMs,
          }));
        }
      }
    }

    if (ctx.extraCalendarEvents) {
      try {
        for (const ev of await ctx.extraCalendarEvents()) {
          const sDate = parseYmd(ev.date);
          if (!sDate) continue;
          const eDate = parseYmd(ev.endDate) ?? undefined;
          recByUid.set(ev.uid, makeAllDayResource({
            uid: ev.uid,
            startDate: sDate,
            endDate: eDate,
            summary: ev.summary,
            description: ev.description ?? "",
            categories: ev.categories ?? "AMALGATIVE-RECORD",
            stampMs: Date.now(),
          }));
        }
      } catch {
        /* keep synced events if extension fails */
      }
    }

    out.push(...recByUid.values());
  }

  return out;
}

async function buildDirectoryResources(ctx: HttpCtx): Promise<DavResource[]> {
  const byEmail = new Map<string, { id: string; role: string; handle?: string | null }>();
  for (const m of ctx.store.listMembers()) {
    byEmail.set(m.id.toLowerCase(), { id: m.id, role: m.role });
  }
  if (ctx.extraDirectoryMembers) {
    try {
      for (const m of await ctx.extraDirectoryMembers()) {
        const key = m.id.toLowerCase();
        if (!byEmail.has(key)) byEmail.set(key, m);
      }
    } catch {
      /* keep local directory if extension fails */
    }
  }
  const resources: DavResource[] = [...byEmail.values()].map((m) => {
    const uid = `amalgative-member-${createHash("sha256").update(m.id.toLowerCase()).digest("hex").slice(0, 16)}`;
    const fn = m.handle && m.handle.trim() ? m.handle.trim() : m.id;
    const isEmail = m.id.includes("@");
    const body = [
      "BEGIN:VCARD",
      "VERSION:4.0",
      `UID:${uid}`,
      `FN:${vcardEscape(fn)}`,
      ...(isEmail ? [`EMAIL:${vcardEscape(m.id)}`] : []),
      `NOTE:${vcardEscape(`Amalgative workspace member (${m.role})`)}`,
      "END:VCARD",
      "",
    ].join("\r\n");
    return {
      href: `/carddav/directory/${encodeURIComponent(uid)}.vcf`,
      etag: etagFor(body),
      contentType: "text/vcard; charset=utf-8",
      body,
      displayName: fn,
    };
  });

  // Export Amalgative Record contacts as vCard 3.0 entries (matching dav-export.ts UID format)
  if (ctx.services.isEnabled("record")) {
    const recByUid = new Map<string, DavResource>();
    const recWorkspaces = ctx.store.listRecordWorkspaces().slice(0, 50);
    for (const ws of recWorkspaces) {
      const evs = ctx.store.listRecordEvents(ws.workspace, { limit: 5000 }).map((r) => r.event);
      for (const c of projectRecordContacts(evs)) {
        const uid = `amalgative-rec-contact-${recordSlug(c.id)}`;
        const lines = [
          "BEGIN:VCARD",
          "VERSION:3.0",
          `UID:${uid}`,
          `FN:${vcardEscape(c.name)}`,
        ];
        if (c.company) lines.push(`ORG:${vcardEscape(c.company)}`);
        if (c.trade) lines.push(`TITLE:${vcardEscape(c.trade)}`);
        if (c.email) lines.push(`EMAIL;TYPE=INTERNET:${vcardEscape(c.email)}`);
        if (c.phone) lines.push(`TEL;TYPE=WORK:${vcardEscape(c.phone)}`);
        if (c.address) lines.push(`ADR;TYPE=WORK:;;${vcardEscape(c.address)};;;;`);
        if (c.ccb) lines.push(`NOTE:${vcardEscape(`CCB #${c.ccb}`)}`);
        lines.push("END:VCARD", "");
        const body = lines.join("\r\n");
        recByUid.set(uid, {
          href: `/carddav/directory/${encodeURIComponent(uid)}.vcf`,
          etag: etagFor(body),
          contentType: "text/vcard; charset=utf-8",
          body,
          displayName: c.name,
        });
      }
    }
    resources.push(...recByUid.values());
  }

  return resources;
}

function sendMultiStatus(res: ServerResponse, xml: string): void {
  const buf = Buffer.from(xml, "utf8");
  res.writeHead(207, {
    "content-type": "application/xml; charset=utf-8",
    "content-length": String(buf.byteLength),
    "cache-control": "private, no-store",
  });
  res.end(buf);
}

function renderCollectionXml(opts: {
  collectionHref: string;
  displayName: string;
  resourceTypeXml: string;
  items: DavResource[];
  depth: string;
  includeDataTag: "calendar-data" | "address-data" | null;
}): string {
  const ctag = etagFor(opts.items.map((i) => i.etag).join(","));
  const syncToken = `amalgative-sync-${ctag.replace(/"/g, "")}`;
  const parts: string[] = [
    `<?xml version="1.0" encoding="utf-8"?>`,
    `<D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav" xmlns:A="urn:ietf:params:xml:ns:carddav" xmlns:CS="http://calendarserver.org/ns/">`,
    `<D:response>`,
    `<D:href>${xmlEscape(opts.collectionHref)}</D:href>`,
    `<D:propstat><D:prop>`,
    `<D:displayname>${xmlEscape(opts.displayName)}</D:displayname>`,
    `<D:resourcetype>${opts.resourceTypeXml}</D:resourcetype>`,
    `<D:current-user-privilege-set><D:privilege><D:read/></D:privilege></D:current-user-privilege-set>`,
    `<D:sync-token>${xmlEscape(syncToken)}</D:sync-token>`,
    `<CS:getctag>${xmlEscape(ctag)}</CS:getctag>`,
    `<D:getetag>${xmlEscape(ctag)}</D:getetag>`,
    `</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat>`,
    `</D:response>`,
  ];
  if (opts.depth !== "0") {
    for (const item of opts.items) {
      const dataNode =
        opts.includeDataTag === "calendar-data"
          ? `<C:calendar-data>${xmlEscape(item.body)}</C:calendar-data>`
          : opts.includeDataTag === "address-data"
            ? `<A:address-data>${xmlEscape(item.body)}</A:address-data>`
            : "";
      parts.push(
        `<D:response>`,
        `<D:href>${xmlEscape(item.href)}</D:href>`,
        `<D:propstat><D:prop>`,
        `<D:displayname>${xmlEscape(item.displayName)}</D:displayname>`,
        `<D:getetag>${xmlEscape(item.etag)}</D:getetag>`,
        `<D:getcontenttype>${xmlEscape(item.contentType)}</D:getcontenttype>`,
        dataNode,
        `</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat>`,
        `</D:response>`,
      );
    }
  }
  parts.push(`</D:multistatus>`);
  return parts.join("");
}

function renderReportXml(
  items: DavResource[],
  dataTag: "calendar-data" | "address-data",
): string {
  const ctag = etagFor(items.map((i) => i.etag).join(","));
  const syncToken = `amalgative-sync-${ctag.replace(/"/g, "")}`;
  const parts: string[] = [
    `<?xml version="1.0" encoding="utf-8"?>`,
    `<D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav" xmlns:A="urn:ietf:params:xml:ns:carddav">`,
  ];
  for (const item of items) {
    const dataNode =
      dataTag === "calendar-data"
        ? `<C:calendar-data>${xmlEscape(item.body)}</C:calendar-data>`
        : `<A:address-data>${xmlEscape(item.body)}</A:address-data>`;
    parts.push(
      `<D:response>`,
      `<D:href>${xmlEscape(item.href)}</D:href>`,
      `<D:propstat><D:prop>`,
      `<D:getetag>${xmlEscape(item.etag)}</D:getetag>`,
      dataNode,
      `</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat>`,
      `</D:response>`,
    );
  }
  parts.push(`<D:sync-token>${xmlEscape(syncToken)}</D:sync-token>`);
  parts.push(`</D:multistatus>`);
  return parts.join("");
}

function sendPrincipalXml(res: ServerResponse, href: string, principalHref: string): void {
  sendMultiStatus(
    res,
    `<?xml version="1.0" encoding="utf-8"?>` +
      `<D:multistatus xmlns:D="DAV:">` +
      `<D:response><D:href>${xmlEscape(href)}</D:href><D:propstat><D:prop>` +
      `<D:current-user-principal><D:href>${xmlEscape(principalHref)}</D:href></D:current-user-principal>` +
      `</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>` +
      `</D:multistatus>`,
  );
}

function sendHomeSetXml(res: ServerResponse, principalHref: string, tag: "C:calendar-home-set" | "A:addressbook-home-set", homeHref: string): void {
  sendMultiStatus(
    res,
    `<?xml version="1.0" encoding="utf-8"?>` +
      `<D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav" xmlns:A="urn:ietf:params:xml:ns:carddav">` +
      `<D:response><D:href>${xmlEscape(principalHref)}</D:href><D:propstat><D:prop>` +
      `<${tag}><D:href>${xmlEscape(homeHref)}</D:href></${tag}>` +
      `</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>` +
      `</D:multistatus>`,
  );
}

export function handleDavAndSpaces(req: IncomingMessage, res: ServerResponse, url: URL, ctx: HttpCtx): boolean {
  const p = url.pathname;

  if (p === "/me/spaces" && req.method === "GET") {
    if (!ctx.services.isEnabled("mailDav")) {
      serviceDisabled(res, "mailDav");
      return true;
    }
    const caller = authenticate(req, ctx);
    if (!caller) {
      json(res, 401, { error: "unauthorized" });
      return true;
    }
    const idLower = caller.identity.toLowerCase();
    void (async () => {
      const planrooms: Array<{ id: string; name: string; role: string }> = [];
      for (const pr of await ctx.store.listPlanrooms()) {
        if (pr.state === "deleted") continue;
        if (caller.isAdmin) {
          planrooms.push({ id: pr.id, name: pr.title, role: "admin" });
          continue;
        }
        if (pr.host.toLowerCase() === idLower) {
          planrooms.push({ id: pr.id, name: pr.title, role: "owner" });
          continue;
        }
        const invites = await ctx.store.listPlanroomInvites(pr.id);
        const inv = invites.find((i) => i.email.toLowerCase() === idLower);
        if (inv) {
          planrooms.push({ id: pr.id, name: pr.title, role: inv.role });
        } else if (pr.mode === "open") {
          planrooms.push({ id: pr.id, name: pr.title, role: pr.openRole });
        }
      }
      const draftSpaces: Array<{ id: string; name: string; role: string }> = [];
      for (const ds of ctx.store.listDraftSpaces()) {
        if (ds.state === "deleted") continue;
        if (caller.isAdmin) {
          draftSpaces.push({ id: ds.id, name: ds.title, role: "admin" });
          continue;
        }
        if (ds.host.toLowerCase() === idLower) {
          draftSpaces.push({ id: ds.id, name: ds.title, role: "owner" });
          continue;
        }
        const invites = ctx.store.listDraftSpaceInvites(ds.id);
        const inv = invites.find((i) => i.email.toLowerCase() === idLower);
        if (inv) {
          draftSpaces.push({ id: ds.id, name: ds.title, role: inv.role });
        } else if (ds.mode === "open") {
          draftSpaces.push({ id: ds.id, name: ds.title, role: ds.openRole });
        }
      }
      const spaces = [
        ...planrooms.map((x) => ({ id: x.id, kind: "planroom", label: x.name, role: x.role })),
        ...draftSpaces.map((x) => ({ id: x.id, kind: "draft_space", label: x.name, role: x.role })),
      ];
      json(res, 200, { identity: caller.identity, planrooms, draftSpaces, spaces });
    })().catch(() => {
      if (!res.headersSent) json(res, 500, { error: "internal" });
    });
    return true;
  }

  const isWellKnownCal = p === "/.well-known/caldav";
  const isWellKnownCard = p === "/.well-known/carddav";
  const isCal = isWellKnownCal || p === "/caldav" || p.startsWith("/caldav/");
  const isCard = isWellKnownCard || p === "/carddav" || p.startsWith("/carddav/");
  if (!isCal && !isCard) return false;

  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      allow: "OPTIONS, PROPFIND, REPORT, GET",
      dav: isCal ? "1, 2, calendar-access" : "1, 2, addressbook",
      "content-length": "0",
    });
    res.end();
    return true;
  }

  if (!ctx.services.isEnabled("mailDav")) {
    serviceDisabled(res, "mailDav");
    return true;
  }

  const caller = authenticate(req, ctx);
  if (!caller) {
    res.writeHead(401, {
      "www-authenticate": 'Basic realm="Amalgative DAV", Bearer realm="Amalgative"',
      "content-type": "application/json",
    });
    res.end(JSON.stringify({ error: "unauthorized" }));
    return true;
  }

  const method = (req.method || "GET").toUpperCase();
  const depth = typeof req.headers.depth === "string" ? req.headers.depth.trim() : "1";

  if (isWellKnownCal && method === "PROPFIND") {
    req.resume();
    sendPrincipalXml(res, "/.well-known/caldav", "/caldav/principal/");
    return true;
  }
  if (isWellKnownCard && method === "PROPFIND") {
    req.resume();
    sendPrincipalXml(res, "/.well-known/carddav", "/carddav/principal/");
    return true;
  }
  if ((p === "/caldav/principal" || p === "/caldav/principal/") && method === "PROPFIND") {
    req.resume();
    sendHomeSetXml(res, "/caldav/principal/", "C:calendar-home-set", "/caldav/");
    return true;
  }
  if ((p === "/carddav/principal" || p === "/carddav/principal/") && method === "PROPFIND") {
    req.resume();
    sendHomeSetXml(res, "/carddav/principal/", "A:addressbook-home-set", "/carddav/");
    return true;
  }

  if (isCal) {
    void (async () => {
      const items = await buildCalendarResources(ctx);
      if (method === "GET") {
        const hit = items.find((i) => i.href === p || decodeURIComponent(i.href) === decodeURIComponent(p));
        if (!hit) return json(res, 404, { error: "event not found" });
        const buf = Buffer.from(hit.body, "utf8");
        res.writeHead(200, {
          "content-type": hit.contentType,
          "content-length": String(buf.byteLength),
          etag: hit.etag,
        });
        res.end(buf);
        return;
      }
      if (method === "PROPFIND") {
        req.resume();
        if (p === "/caldav" || p === "/caldav/") {
          sendMultiStatus(
            res,
            renderCollectionXml({
              collectionHref: "/caldav/team/",
              displayName: "Amalgative Team Calendar",
              resourceTypeXml: "<D:collection/><C:calendar/>",
              items: [],
              depth: "0",
              includeDataTag: null,
            }),
          );
          return;
        }
        sendMultiStatus(
          res,
          renderCollectionXml({
            collectionHref: "/caldav/team/",
            displayName: "Amalgative Team Calendar",
            resourceTypeXml: "<D:collection/><C:calendar/>",
            items,
            depth,
            includeDataTag: null,
          }),
        );
        return;
      }
      if (method === "REPORT") {
        req.resume();
        sendMultiStatus(res, renderReportXml(items, "calendar-data"));
        return;
      }
      json(res, 405, { error: "read-only CalDAV collection" });
    })().catch(() => {
      if (!res.headersSent) json(res, 500, { error: "internal" });
    });
    return true;
  }

  // CardDAV
  void (async () => {
    const items = await buildDirectoryResources(ctx);
    if (method === "GET") {
      const hit = items.find((i) => i.href === p || decodeURIComponent(i.href) === decodeURIComponent(p));
      if (!hit) return json(res, 404, { error: "contact not found" });
      const buf = Buffer.from(hit.body, "utf8");
      res.writeHead(200, {
        "content-type": hit.contentType,
        "content-length": String(buf.byteLength),
        etag: hit.etag,
      });
      res.end(buf);
      return;
    }
    if (method === "PROPFIND") {
      req.resume();
      if (p === "/carddav" || p === "/carddav/") {
        sendMultiStatus(
          res,
          renderCollectionXml({
            collectionHref: "/carddav/directory/",
            displayName: "Amalgative Directory",
            resourceTypeXml: "<D:collection/><A:addressbook/>",
            items: [],
            depth: "0",
            includeDataTag: null,
          }),
        );
        return;
      }
      sendMultiStatus(
        res,
        renderCollectionXml({
          collectionHref: "/carddav/directory/",
          displayName: "Amalgative Directory",
          resourceTypeXml: "<D:collection/><A:addressbook/>",
          items,
          depth,
          includeDataTag: null,
        }),
      );
      return;
    }
    if (method === "REPORT") {
      req.resume();
      sendMultiStatus(res, renderReportXml(items, "address-data"));
      return;
    }
    json(res, 405, { error: "read-only CardDAV collection" });
  })().catch(() => {
    if (!res.headersSent) json(res, 500, { error: "internal" });
  });
  return true;
}
