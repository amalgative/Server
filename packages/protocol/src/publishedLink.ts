/**
 * Published read-only links — `amalgative_manage` `spec.md` §14.3,
 * `docs/hosting.md` §2.7, "the largest new attack surface in the family".
 *
 * §2.7's requirement, in one sentence: **a scoped, expiring, single-purpose token
 * that grants exactly one capability against exactly one target and NEVER grants
 * room access.** Rate-limited, revocable, and listed with access counts (§14.3).
 *
 * ## Why this is a STORED token and the connect ticket is a signed one
 *
 * ⚠ **Both exist, they are not the same shape, and the difference is not
 * inconsistency.** A connect ticket (`licensing/ticket.ts`) is HMAC-signed and
 * stateless because it lives for sixty seconds and nobody ever revokes one — the
 * server can verify it without touching a database, which is the whole point on a
 * hot join path. A published link is the opposite animal: §14.3 requires it to be
 * **listed with access counts** and **revocable individually**, and both of those
 * are state. A signed token would need a revocation list and a counter beside it,
 * which is a database read on every access — the cost it was supposed to avoid,
 * plus a second source of truth.
 *
 * ## ⚠ The secret is never stored
 *
 * What is stored is a SHA-256 of the token, exactly as a password would be. A
 * published link is a bearer credential: anyone holding the string is the
 * recipient. If the table leaks, hashes are useless to the reader; the tokens
 * themselves would be every live link in the workspace.
 *
 * ⚠ **Comparison is constant-time**, for the same reason it is on the ticket: a
 * byte-by-byte early return leaks the prefix to anybody who can time it.
 *
 * ## What a link can never do
 *
 * ⚠ **No token grants room access**, and that is structural rather than a check:
 * the ws-host authorizer takes a ROOM code or a seat ticket, and nothing in this
 * module produces either. A published link is read over HTTP against one target.
 * ⚠ **`capability` is a single value, not a set.** §2.7 says "exactly one
 * capability against exactly one target"; a list would make "read a view" and
 * "submit a form" the same object with a flag, and the flag would eventually be
 * wrong.
 */

import { createHash, timingSafeEqual } from "node:crypto";
import { z } from "zod";

/**
 * Bump the MAJOR when the meaning of a stored link changes incompatibly.
 * 1.1.0 (2026-09-23): `downloadArtifact` and `recipient`, for a finished Huddle's download
 * links (`docs/HUDDLE.md` §A9.2). Additive — an older reader never meets one, because
 * nothing but the Huddle routes mints them.
 * 1.2.0 (2026-09-23): `shareFile`, a Plan Room share link to ONE version of ONE file
 * (`docs/PLANROOM.md` §7), served at `/s/`. Additive, same reasoning. ⚠ Its password is NOT
 * in `passwordHash` — that field's unsalted SHA-256 is wrong for a human-chosen password
 * (`HUDDLE.md` §A9.3); the Plan Room keeps a scrypt hash beside the link instead.
 */
export const PUBLISHED_LINK_SCHEMA_VERSION = "1.2.0";

/**
 * The one thing a link lets somebody do.
 *
 * ⚠ Deliberately small, and it is a `z.enum` rather than a string so a link cannot
 * be minted for a capability nothing serves. §10.2's forms and §11.4's update
 * requests are the other two unauthenticated surfaces §2.7 names; they are listed
 * here so the shape is right when they arrive, and nothing serves them yet.
 */
export const LinkCapabilitySchema = z.enum(["viewSheet", "submitForm", "updateRequest", "downloadArtifact", "shareFile"]);
export type LinkCapability = z.infer<typeof LinkCapabilitySchema>;

export const PublishedLinkSchema = z
  .object({
    id: z.string().min(1),
    workspaceId: z.string().min(1),
    /** ⚠ A SHA-256 of the token. The token itself is shown once, at creation. */
    tokenHash: z.string().min(1),
    capability: LinkCapabilitySchema,
    /** What it points at — a sheet id, a dynamic view id, a form id. One thing. */
    targetId: z.string().min(1),
    /**
     * The dynamic view this link reads THROUGH, when it has one.
     *
     * ⚠ **A published link is not a way around §14.2.** Where a link names a view,
     * the reader gets exactly what that view exposes, resolved the same way it is
     * for a person — §14.4's "granting access to a view grants access to exactly
     * the rows and columns that object exposes" does not have an exception for
     * anonymous readers.
     */
    viewId: z.string().optional(),
    /** Epoch ms, or absent for a link that does not expire. */
    expiresAt: z.number().int().positive().optional(),
    /** ⚠ A hash, never a password. Absent means no password. */
    passwordHash: z.string().optional(),
    /** §14.3's flag. Advisory to the renderer; it is not a permission. */
    noDownload: z.boolean().default(false),
    createdAt: z.number().int().nonnegative(),
    createdBy: z.string().min(1),
    /**
     * Who a `downloadArtifact` link was made FOR — a label the host typed, usually an
     * address. ⚠ One link per (recipient, artifact), so revoking one person's access does
     * not revoke everyone's (§A9.2). It is a label, never a check: a bearer link is
     * whoever holds it.
     */
    recipient: z.string().min(1).max(320).optional(),
    /** §14.3 — "listed with their access counts". */
    accessCount: z.number().int().nonnegative().default(0),
    /** Epoch ms when it was revoked. Present means dead, whatever else says. */
    revokedAt: z.number().int().positive().optional(),
  })
  .strict();
export type PublishedLink = z.infer<typeof PublishedLinkSchema>;

/** Hash a token or a password for storage. */
export function hashSecret(secret: string): string {
  return createHash("sha256").update(secret, "utf8").digest("hex");
}

/** ⚠ Constant-time. A byte-by-byte compare leaks the prefix to anybody timing it. */
export function secretMatches(secret: string, hash: string): boolean {
  const a = Buffer.from(hashSecret(secret), "hex");
  const b = Buffer.from(hash, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

export type LinkRefusal =
  | "unknown"
  | "revoked"
  | "expired"
  | "password-required"
  | "password-wrong"
  | "wrong-capability";

export type LinkVerdict = { ok: true; link: PublishedLink } | { ok: false; reason: LinkRefusal };

/**
 * May this request use this link?
 *
 * ⚠ **Order matters and is chosen, not incidental.** Revocation and expiry are
 * answered BEFORE the password, so a dead link never becomes a password oracle —
 * otherwise "wrong password" on a revoked link tells an attacker the link was real.
 *
 * ⚠ **An absent link and a wrong one are the same answer** (`unknown`), for the
 * same reason.
 *
 * ⚠ **The clock is an argument.** `plan.md` invariant 1 in Manage says the engine
 * never reads a clock, and the reasoning is the same here for a different purpose:
 * an expiry test that cannot be given a time cannot be tested at the boundary,
 * which is the only place expiry is ever interesting.
 */
export function linkVerdict(
  link: PublishedLink | null,
  request: { capability: LinkCapability; password?: string },
  now: number,
): LinkVerdict {
  if (!link) return { ok: false, reason: "unknown" };
  if (link.revokedAt !== undefined) return { ok: false, reason: "revoked" };
  if (link.expiresAt !== undefined && link.expiresAt <= now) return { ok: false, reason: "expired" };

  // ⚠ Checked even though the caller looked the link up BY capability: a caller
  // that forgets is the ordinary way one surface starts serving another's tokens.
  if (link.capability !== request.capability) return { ok: false, reason: "wrong-capability" };
  if (link.passwordHash !== undefined) {
    if (request.password === undefined) return { ok: false, reason: "password-required" };
    if (!secretMatches(request.password, link.passwordHash)) return { ok: false, reason: "password-wrong" };
  }
  return { ok: true, link };
}

/**
 * What a person may be told about a refusal.
 *
 * ⚠ **"Expired" and "revoked" are collapsed into one message on purpose.** The
 * holder of a dead link learns it is dead, which is all they can act on; telling
 * them WHICH tells somebody probing that the link existed and when it stopped.
 * ⚠ The distinction is kept in the verdict for the server's own logs, where it is
 * useful and not visible.
 */
export function refusalMessage(reason: LinkRefusal): string {
  switch (reason) {
    case "password-required":
      return "This link needs a password.";
    case "password-wrong":
      return "That password is not right.";
    default:
      return "This link is no longer available.";
  }
}

// ── The artifact: what a link actually SERVES ───────────────────────────────

/**
 * **Decided by the user 2026-07-31: a published link serves a STATIC EXPORT,
 * frozen at mint, and the ROOM HOST serves it.**
 *
 * ## Why frozen, and what it costs
 *
 * ⚠ **The server runs neither the CPM engine nor §12's plotter, and A5 is why that
 * matters.** `amalgative_manage` A5 says derived values are never transmitted —
 * every date, float and criticality mark is recomputed by whoever renders. So
 * "the server renders the page" is not a rendering job, it is a port of the
 * scheduling engine *and* the output pipeline into this repo, kept in step with
 * Manage forever. A frozen artifact needs neither.
 *
 * ⚠ **The security consequence is the real prize: the server never sends sheet
 * DATA to an anonymous reader at all.** There is no row, no cell and no narrowing
 * decision on this path — only opaque bytes and the verdict that releases them.
 * That is the largest available reduction of `docs/hosting.md` §2.7's surface, and
 * it is why the conservative token can afford the serving half.
 *
 * ⚠ **What it costs, stated rather than implied: the artifact is stale the moment
 * the programme moves.** `renderedAt` travels with it so a reader is never left to
 * assume it is live, and re-publishing is a new artifact rather than a silent
 * refresh.
 *
 * ## ⚠ Whose authority a link carries
 *
 * **The bytes are rendered by a CLIENT and this server cannot see inside them.** A
 * published link therefore carries the **publisher's** authority: it is what that
 * person could already see, frozen and handed on — the same act as emailing a PDF,
 * which is why it is not a hole in Manage's invariant 6. What it is **not** is a
 * §14.2 dynamic view evaluated per reader. `PublishedLink.viewId` records what the
 * export was rendered *from*; the server does not check it and cannot. Anything
 * that ever needs per-reader evaluation must go down the room path, where the
 * narrowing chokepoint is.
 */

/**
 * The content types a host will serve back.
 *
 * ⚠ **An allow-list, and this is THE security decision of the serving half.** The
 * bytes come from a client and go out from the server's own origin, so the content
 * type decides whether an artifact is a document or a script. PDF and PNG are inert
 * as documents; both are also what §12's emitter already produces.
 *
 * ⚠⚠ **SVG is REFUSED, and it is refused precisely because §12 emits it.** An
 * `image/svg+xml` response is a document, not an image: it may carry `<script>`,
 * and served from this origin that script runs *as* the server — reading any
 * same-origin cookie, and calling `/admin/*` with whatever the reader's browser
 * would send. It is the single most tempting mistake available here, because SVG
 * is the pipeline's native output and the one that would look sharpest. It arrives
 * as PDF instead.
 */
export const ARTIFACT_CONTENT_TYPES = ["application/pdf", "image/png"] as const;
export const ArtifactContentTypeSchema = z.enum(ARTIFACT_CONTENT_TYPES);
export type ArtifactContentType = z.infer<typeof ArtifactContentTypeSchema>;

/** How large an artifact a host will accept. A programme plots to a few MB. */
export const MAX_ARTIFACT_BYTES = 32 * 1024 * 1024;

/**
 * An artifact's metadata. The BYTES are stored and passed separately.
 *
 * ⚠ **Deliberately not carrying the bytes**, so §14.3's listing can read every
 * link's metadata without dragging a megabyte per row off the disk, and so nothing
 * ever hands a multi-megabyte buffer to `zod` to be walked.
 */
export const PublishedArtifactSchema = z
  .object({
    linkId: z.string().min(1),
    contentType: ArtifactContentTypeSchema,
    byteLength: z.number().int().nonnegative().max(MAX_ARTIFACT_BYTES),
    /** ⚠ Of the BYTES, so a truncated read is detectable rather than served short. */
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    /** Epoch ms the export was rendered. Served to the reader — see above. */
    renderedAt: z.number().int().nonnegative(),
    /** What the reader's browser should call it. ⚠ Sanitised on the way out. */
    filename: z.string().max(200).optional(),
  })
  .strict();
export type PublishedArtifact = z.infer<typeof PublishedArtifactSchema>;

/**
 * A filename fit to put in a header.
 *
 * ⚠ **The filename is client-supplied and goes into `Content-Disposition`.** A
 * quote closes the parameter and a CR/LF ends the header — `"; x=` or a newline
 * followed by a header of the attacker's choosing is response-splitting, on the
 * one response an anonymous reader can reach. Everything outside a small safe set
 * is dropped rather than escaped: escaping is a rule to get right repeatedly, and
 * dropping is a rule that is right once.
 */
export function safeFilename(name: string | undefined, contentType: ArtifactContentType): string {
  const ext = contentType === "application/pdf" ? "pdf" : "png";
  const cleaned = (name ?? "").replace(/[^A-Za-z0-9._ -]/g, "").trim().slice(0, 100);
  // ⚠ A name of only dots is `.`/`..` — a path, not a filename.
  if (!cleaned || /^\.+$/.test(cleaned)) return `published.${ext}`;
  return cleaned.toLowerCase().endsWith(`.${ext}`) ? cleaned : `${cleaned}.${ext}`;
}

/**
 * Every header a host must set when it releases an artifact.
 *
 * ⚠ **One function rather than a header set written at the response site**, on
 * `docs/hosting.md` §2.6's own discipline: the next surface that serves a link
 * (cloud, when it arrives) composes this instead of remembering five headers, and
 * a test can assert the set rather than the wiring.
 */
export function artifactHeaders(
  link: Pick<PublishedLink, "noDownload">,
  artifact: PublishedArtifact,
): Record<string, string> {
  return {
    "content-type": artifact.contentType,
    "content-length": String(artifact.byteLength),
    /**
     * ⚠ **`nosniff`** — without it a browser may sniff bytes and decide a PNG is
     * HTML, which hands back exactly the same-origin script the allow-list above
     * exists to refuse.
     */
    "x-content-type-options": "nosniff",
    /**
     * ⚠ **`sandbox` with no origin** — a PDF may carry JavaScript, and a sandboxed
     * document has no origin to act with, so the allow-list is not the only thing
     * standing between an uploaded file and this server's cookies.
     */
    "content-security-policy": "sandbox; default-src 'none'",
    /**
     * ⚠⚠ **The TOKEN IS IN THE URL** — that is what a published link is. Any
     * navigation out of the served document would put that bearer credential in a
     * `Referer` header and hand the link to a third party's access log.
     */
    "referrer-policy": "no-referrer",
    /**
     * ⚠ **`no-store`, not merely `private`** — a revoked link must stop working,
     * and a cached copy is a link that keeps working after revocation with nothing
     * to revoke it in.
     */
    "cache-control": "no-store",
    /**
     * §14.3's "no download" flag. ⚠ **Advisory, and the schema already says so** —
     * a reader holding a rendered PDF can always save it, so `inline` withholds the
     * browser's own download affordance and claims nothing more. Pretending
     * otherwise would be the one thing worse than not having the flag.
     */
    "content-disposition": `${link.noDownload ? "inline" : "attachment"}; filename="${safeFilename(artifact.filename, artifact.contentType)}"`,
  };
}

/**
 * The HTTP status a refusal deserves.
 *
 * ⚠ **Unknown, revoked and expired are all 404**, matching `refusalMessage`'s
 * collapse: a 403 on a revoked link would say "this existed" to anyone counting
 * status codes, which is the same oracle the message text already refuses to be.
 */
export function refusalStatus(reason: LinkRefusal): number {
  return reason === "password-required" || reason === "password-wrong" ? 401 : 404;
}
