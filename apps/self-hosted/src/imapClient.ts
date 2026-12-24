/**
 * Minimal read-only IMAP4rev1 client over Node `net`/`tls` for self-hosted
 * 24/7 Mail Auto-Reply polling.
 *
 * Security invariants:
 * - Always uses implicit TLS or mandatory STARTTLS (refuses cleartext LOGIN).
 * - Opens INBOX exclusively with `EXAMINE INBOX` (read-only; never modifies `\Seen`).
 * - Never opens Sent/Drafts/Trash/Junk/Archive.
 * - Uses `BODY.PEEK[HEADER]` so flags are untouched.
 * - Scrubs credentials from every surfaced error.
 */

import { connect as netConnect, isIP, type Socket } from "node:net";
import { connect as tlsConnect, type ConnectionOptions as TlsConnectionOptions, type TLSSocket } from "node:tls";
import { scrub } from "./mail.ts";

export interface ImapPollOptions {
  host: string;
  port: number;
  tls: "implicit" | "starttls";
  username: string;
  password: string;
  sinceSec: number;
  maxMessages?: number;
  commandTimeoutMs?: number;
  totalTimeoutMs?: number;
  /** Optional TLS overrides (used only by local self-signed loopback tests). */
  tlsOptions?: TlsConnectionOptions;
}

export interface ImapFetchedMessage {
  uid: string;
  internalDateSec: number | null;
  headers: Array<[string, string]>;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

export function formatImapDate(epochSec: number): string {
  const d = new Date(epochSec * 1000);
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${day}-${MONTHS[d.getUTCMonth()]!}-${d.getUTCFullYear()}`;
}

function encodeImapArg(value: string): string {
  if (/[\r\n]/.test(value)) {
    throw new Error("IMAP argument must not contain CR/LF");
  }
  const escaped = value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return `"${escaped}"`;
}

function decodeRfc2047Word(charset: string, encoding: string, data: string): string {
  const cs = charset.toLowerCase();
  if (cs !== "utf-8" && cs !== "utf8" && cs !== "us-ascii" && cs !== "ascii" && cs !== "iso-8859-1") {
    return data;
  }
  const enc = encoding.toUpperCase();
  let buf: Buffer;
  if (enc === "B") {
    buf = Buffer.from(data, "base64");
  } else if (enc === "Q") {
    const bytes: number[] = [];
    for (let i = 0; i < data.length; i++) {
      const ch = data[i]!;
      if (ch === "_") {
        bytes.push(0x20);
      } else if (ch === "=" && i + 2 < data.length && /^[0-9a-fA-F]{2}$/.test(data.slice(i + 1, i + 3))) {
        bytes.push(parseInt(data.slice(i + 1, i + 3), 16));
        i += 2;
      } else {
        bytes.push(data.charCodeAt(i) & 0xff);
      }
    }
    buf = Buffer.from(bytes);
  } else {
    return data;
  }
  return cs === "iso-8859-1" ? buf.toString("latin1") : buf.toString("utf8");
}

function decodeHeaderWords(value: string): string {
  return value.replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (_m, cs: string, enc: string, text: string) => {
    try {
      return decodeRfc2047Word(cs, enc, text);
    } catch {
      return text;
    }
  });
}

export function parseRawHeaders(rawHeaderBlock: string): Array<[string, string]> {
  const unfolded = rawHeaderBlock.replace(/\r?\n[ \t]+/g, " ");
  const out: Array<[string, string]> = [];
  for (const line of unfolded.split(/\r?\n/)) {
    if (!line) continue;
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const name = line.slice(0, colon).trim();
    const val = decodeHeaderWords(line.slice(colon + 1).trim());
    out.push([name, val]);
  }
  return out;
}

class ImapBufferedReader {
  private buf: Buffer = Buffer.alloc(0);
  private ended = false;
  private err: Error | null = null;
  private waiter: (() => void) | null = null;
  private sock: Socket | TLSSocket;

  private readonly onData = (chunk: Buffer) => {
    this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk]);
    this.wake();
  };
  private readonly onEnd = () => {
    this.ended = true;
    this.wake();
  };
  private readonly onError = (e: Error) => {
    this.err = e;
    this.ended = true;
    this.wake();
  };

  constructor(sock: Socket | TLSSocket) {
    this.sock = sock;
    this.attach(sock);
  }

  private attach(sock: Socket | TLSSocket): void {
    this.sock = sock;
    sock.on("data", this.onData);
    sock.on("end", this.onEnd);
    sock.on("close", this.onEnd);
    sock.on("error", this.onError);
  }

  detach(): void {
    this.sock.off("data", this.onData);
    this.sock.off("end", this.onEnd);
    this.sock.off("close", this.onEnd);
    this.sock.off("error", this.onError);
  }

  rebind(sock: Socket | TLSSocket): void {
    this.detach();
    this.buf = Buffer.alloc(0);
    this.ended = false;
    this.err = null;
    this.attach(sock);
  }

  private wake(): void {
    const w = this.waiter;
    this.waiter = null;
    w?.();
  }

  private waitForMore(timeoutMs: number): Promise<void> {
    if (this.ended) {
      return Promise.reject(this.err ?? new Error("IMAP connection closed unexpectedly"));
    }
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.waiter === onWake) this.waiter = null;
        reject(new Error("IMAP command timed out"));
      }, timeoutMs);
      timer.unref?.();
      const onWake = () => {
        clearTimeout(timer);
        if (this.err) reject(this.err);
        else resolve();
      };
      this.waiter = onWake;
    });
  }

  async readLine(timeoutMs: number): Promise<string> {
    while (true) {
      const idx = this.buf.indexOf(0x0a); // \n
      if (idx >= 0) {
        let end = idx;
        if (end > 0 && this.buf[end - 1] === 0x0d) end -= 1;
        const line = this.buf.subarray(0, end).toString("utf8");
        this.buf = this.buf.subarray(idx + 1);
        return line;
      }
      if (this.ended) {
        throw this.err ?? new Error("IMAP connection closed unexpectedly");
      }
      await this.waitForMore(timeoutMs);
    }
  }

  async readBytes(count: number, timeoutMs: number): Promise<Buffer> {
    if (count > 2 * 1024 * 1024) {
      throw new Error("IMAP literal exceeds 2 MiB header limit");
    }
    while (this.buf.length < count) {
      if (this.ended) {
        throw this.err ?? new Error("IMAP connection closed during literal read");
      }
      await this.waitForMore(timeoutMs);
    }
    const out = Buffer.from(this.buf.subarray(0, count));
    this.buf = this.buf.subarray(count);
    return out;
  }
}

interface ImapItem {
  line: string;
  literals: Buffer[];
}

interface ImapCommandResult {
  status: "OK" | "NO" | "BAD";
  text: string;
  items: ImapItem[];
}

async function readCommandResult(
  reader: ImapBufferedReader,
  tag: string,
  timeoutMs: number,
): Promise<ImapCommandResult> {
  const items: ImapItem[] = [];
  while (true) {
    let line = await reader.readLine(timeoutMs);
    const literals: Buffer[] = [];
    while (true) {
      const litMatch = /\{(\d+)\}$/.exec(line);
      if (!litMatch) break;
      const len = Number(litMatch[1]);
      const data = await reader.readBytes(len, timeoutMs);
      literals.push(data);
      const cont = await reader.readLine(timeoutMs);
      line = `${line} ${cont}`;
    }
    if (line.startsWith(`${tag} `)) {
      const rest = line.slice(tag.length + 1);
      const m = /^(OK|NO|BAD)\b\s*(.*)$/i.exec(rest);
      const status = (m ? m[1]!.toUpperCase() : "BAD") as "OK" | "NO" | "BAD";
      return { status, text: m ? m[2]! : rest, items };
    }
    items.push({ line, literals });
  }
}

function writeRaw(sock: Socket | TLSSocket, line: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    sock.write(`${line}\r\n`, (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

function parseSearchUids(items: ImapItem[]): string[] {
  const uids: string[] = [];
  for (const item of items) {
    const m = /^\*\s+SEARCH(?:\s+(.*))?$/i.exec(item.line);
    if (!m || !m[1]) continue;
    for (const part of m[1].trim().split(/\s+/)) {
      if (/^\d+$/.test(part)) uids.push(part);
    }
  }
  return uids;
}

function parseFetchedMessages(items: ImapItem[]): ImapFetchedMessage[] {
  const out: ImapFetchedMessage[] = [];
  for (const item of items) {
    if (!/^\*\s+\d+\s+FETCH\b/i.test(item.line)) continue;
    const uidMatch = /\bUID\s+(\d+)\b/i.exec(item.line);
    if (!uidMatch) continue;
    const uid = uidMatch[1]!;

    let internalDateSec: number | null = null;
    const dateMatch = /\bINTERNALDATE\s+"([^"]+)"/i.exec(item.line);
    if (dateMatch) {
      const parsed = Date.parse(dateMatch[1]!);
      if (Number.isFinite(parsed)) internalDateSec = Math.floor(parsed / 1000);
    }

    let rawHeader = "";
    if (item.literals.length > 0) {
      rawHeader = item.literals[0]!.toString("utf8");
    } else {
      const inlineMatch = /BODY\[HEADER\]\s+"((?:\\.|[^"])*)"/i.exec(item.line);
      if (inlineMatch) {
        rawHeader = inlineMatch[1]!.replace(/\\(["\\])/g, "$1");
      }
    }
    out.push({ uid, internalDateSec, headers: parseRawHeaders(rawHeader) });
  }
  return out;
}

export async function fetchInboxHeaders(opts: ImapPollOptions): Promise<ImapFetchedMessage[]> {
  const cmdTimeout = opts.commandTimeoutMs ?? 15_000;
  const totalTimeout = opts.totalTimeoutMs ?? 45_000;
  const maxMessages = opts.maxMessages ?? 100;
  const secrets = opts.password ? [opts.password, Buffer.from(opts.password, "utf8").toString("base64")] : [];

  const state: { sock: Socket | TLSSocket | null; reader: ImapBufferedReader | null } = { sock: null, reader: null };
  let deadlineTimer: NodeJS.Timeout | undefined;
  let timedOut = false;

  const deadline = new Promise<never>((_resolve, reject) => {
    deadlineTimer = setTimeout(() => {
      timedOut = true;
      state.sock?.destroy();
      reject(new Error("IMAP poll timed out"));
    }, totalTimeout);
    deadlineTimer.unref?.();
  });

  const run = async (): Promise<ImapFetchedMessage[]> => {
    if (opts.tls === "implicit") {
      state.sock = await new Promise<TLSSocket>((resolve, reject) => {
        const s = tlsConnect({
          host: opts.host,
          port: opts.port,
          ...(isIP(opts.host) === 0 ? { servername: opts.host } : {}),
          minVersion: "TLSv1.2",
          ...opts.tlsOptions,
        });
        const t = setTimeout(() => {
          s.destroy();
          reject(new Error("IMAP TLS connect timed out"));
        }, cmdTimeout);
        t.unref?.();
        s.once("secureConnect", () => {
          clearTimeout(t);
          resolve(s);
        });
        s.once("error", (err) => {
          clearTimeout(t);
          reject(err);
        });
      });
    } else {
      const plain = await new Promise<Socket>((resolve, reject) => {
        const s = netConnect({ host: opts.host, port: opts.port });
        const t = setTimeout(() => {
          s.destroy();
          reject(new Error("IMAP connect timed out"));
        }, cmdTimeout);
        t.unref?.();
        s.once("connect", () => {
          clearTimeout(t);
          resolve(s);
        });
        s.once("error", (err) => {
          clearTimeout(t);
          reject(err);
        });
      });
      state.sock = plain;
      state.reader = new ImapBufferedReader(plain);
      const greeting = await state.reader.readLine(cmdTimeout);
      if (!/^\*\s+(OK|PREAUTH)\b/i.test(greeting)) {
        throw new Error(`IMAP greeting rejected: ${greeting.slice(0, 120)}`);
      }
      await writeRaw(plain, "A001 STARTTLS");
      const stRes = await readCommandResult(state.reader, "A001", cmdTimeout);
      if (stRes.status !== "OK") {
        throw new Error("IMAP server refused STARTTLS — refusing cleartext LOGIN");
      }
      state.reader.detach();
      const upgraded = await new Promise<TLSSocket>((resolve, reject) => {
        const s = tlsConnect({
          socket: plain,
          ...(isIP(opts.host) === 0 ? { servername: opts.host } : {}),
          minVersion: "TLSv1.2",
          ...opts.tlsOptions,
        });
        const t = setTimeout(() => {
          s.destroy();
          reject(new Error("IMAP STARTTLS upgrade timed out"));
        }, cmdTimeout);
        t.unref?.();
        s.once("secureConnect", () => {
          clearTimeout(t);
          resolve(s);
        });
        s.once("error", (err) => {
          clearTimeout(t);
          reject(err);
        });
      });
      state.sock = upgraded;
      state.reader.rebind(upgraded);
    }

    if (!state.reader) {
      state.reader = new ImapBufferedReader(state.sock!);
      const greeting = await state.reader.readLine(cmdTimeout);
      if (!/^\*\s+(OK|PREAUTH)\b/i.test(greeting)) {
        throw new Error(`IMAP greeting rejected: ${greeting.slice(0, 120)}`);
      }
    }

    let tagSeq = 2;
    const cmd = async (raw: string): Promise<ImapCommandResult> => {
      const tag = `A${String(tagSeq++).padStart(3, "0")}`;
      await writeRaw(state.sock!, `${tag} ${raw}`);
      return readCommandResult(state.reader!, tag, cmdTimeout);
    };

    const loginRes = await cmd(`LOGIN ${encodeImapArg(opts.username)} ${encodeImapArg(opts.password)}`);
    if (loginRes.status !== "OK") {
      throw new Error(`IMAP LOGIN failed: ${loginRes.status}`);
    }

    const examineRes = await cmd("EXAMINE INBOX");
    if (examineRes.status !== "OK") {
      throw new Error(`IMAP EXAMINE INBOX failed: ${examineRes.status}`);
    }

    // Search one day earlier to tolerate IMAP server local-timezone rounding on SINCE.
    const searchDate = formatImapDate(Math.max(0, opts.sinceSec - 86_400));
    const searchRes = await cmd(`UID SEARCH SINCE ${searchDate}`);
    if (searchRes.status !== "OK") {
      throw new Error(`IMAP UID SEARCH failed: ${searchRes.status}`);
    }
    const uids = parseSearchUids(searchRes.items).slice(-maxMessages);
    if (uids.length === 0) {
      await cmd("LOGOUT").catch(() => {});
      return [];
    }

    const fetchRes = await cmd(`UID FETCH ${uids.join(",")} (UID INTERNALDATE BODY.PEEK[HEADER])`);
    if (fetchRes.status !== "OK") {
      throw new Error(`IMAP UID FETCH failed: ${fetchRes.status}`);
    }
    const messages = parseFetchedMessages(fetchRes.items);
    await cmd("LOGOUT").catch(() => {});
    return messages;
  };

  try {
    return await Promise.race([run(), deadline]);
  } catch (e) {
    const msg = timedOut ? "IMAP poll timed out" : e instanceof Error ? e.message : String(e);
    throw new Error(scrub(msg, secrets));
  } finally {
    if (deadlineTimer) clearTimeout(deadlineTimer);
    state.reader?.detach();
    state.sock?.destroy();
  }
}
