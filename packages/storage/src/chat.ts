import type { ChatMessage } from "@amalgative/protocol";

export const CHAT_PAGE_MAX = 200;

/**
 * Capability interface on a `RoomStore` for persistent per-room and Huddle chat.
 */
export interface ChatStore {
  /** Idempotent append by message id. */
  appendChatMessage(msg: ChatMessage): Promise<void>;
  /** Return chronological messages (oldest -> newest) before `opts.before`, clamped to CHAT_PAGE_MAX. */
  listChatMessages(
    room: string,
    opts?: { before?: number; limit?: number },
  ): Promise<{ messages: ChatMessage[]; hasMore: boolean }>;
  /** Delete all chat messages for a room. */
  deleteRoomChat(room: string): Promise<void>;
}

export function hasChatStore(s: unknown): s is ChatStore {
  return (
    typeof s === "object" &&
    s !== null &&
    typeof (s as ChatStore).appendChatMessage === "function" &&
    typeof (s as ChatStore).listChatMessages === "function" &&
    typeof (s as ChatStore).deleteRoomChat === "function"
  );
}
