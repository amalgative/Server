/**
 * Which Huddle a room belongs to — kept in its OWN module on purpose.
 *
 * ⚠⚠ Why not in `huddle.ts`: it needs `parseRoomId` from `messages.ts`, and `messages.ts`
 * now imports `huddle.ts` for the two Huddle frames in `ServerMsgSchema`. Both directions
 * in one pair of files is an import CYCLE, and a cycle between modules that define zod
 * constants hands one of them `undefined` at load time.
 * ⚠⚠ Why not move `parseRoomId` instead: Redline's `collabProtocolDrift.test.ts` requires
 * `export function parseRoomId` to appear literally in `messages.ts`. Moving it would turn
 * a cross-repo gate red for nothing. So this module imports both, and neither imports it.
 */
import { parseRoomId } from "./messages.ts";
import { HuddleDocIdSchema, isHuddleId } from "./huddle.ts";

/**
 * The Huddle a room belongs to, or null when it is not a Huddle's room.
 *
 * A Huddle owns `project:<huddleId>` (its control room) and `doc:<huddleId>/<docId>`
 * (one per document). ⚠⚠ The server's authorizer asks this BEFORE any other check, and
 * a Huddle room is admitted ONLY by a Huddle ticket — never by the server-wide join
 * code. Without that, anyone holding the server's code could open a Huddle's documents
 * with no Huddle code, no password and no place on its invite list.
 */
export function huddleIdOfRoom(room: string): string | null {
  const r = parseRoomId(room);
  return r && isHuddleId(r.projectId) ? r.projectId : null;
}

/**
 * Is this a room a Huddle can actually HAVE — its control room, or a document room
 * with a well-formed document id?
 *
 * ⚠⚠ Kept SEPARATE from `huddleIdOfRoom` on purpose, and that separation is a security
 * property. A room that claims a Huddle's id but carries a malformed document id must
 * still count as that Huddle's — and be REFUSED — rather than be treated as an ordinary
 * room and admitted by the server-wide join code. Folding the two checks into one made
 * exactly that bypass, and it was caught before it shipped.
 */
export function isWellFormedHuddleRoom(room: string): boolean {
  const r = parseRoomId(room);
  if (!r || !isHuddleId(r.projectId)) return false;
  return r.scope === "project" || HuddleDocIdSchema.safeParse(r.docId).success;
}
