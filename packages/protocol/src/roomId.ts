import { z } from "zod";

/** A room id and its parsed scope. */
export const RoomScopeSchema = z.enum(["doc", "project"]);
export type RoomScope = z.infer<typeof RoomScopeSchema>;

/** Parse a room id into `{ scope, projectId, docId? }`. Returns null if malformed. */
export function parseRoomId(
  room: string,
): { scope: RoomScope; projectId: string; docId?: string } | null {
  const [head, ...rest] = room.split(":");
  const body = rest.join(":");
  if (head === "project" && body) return { scope: "project", projectId: body };
  if (head === "doc" && body.includes("/")) {
    const slash = body.indexOf("/");
    const projectId = body.slice(0, slash);
    const docId = body.slice(slash + 1);
    if (projectId && docId) return { scope: "doc", projectId, docId };
  }
  return null;
}
