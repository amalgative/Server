import { z } from "zod";

export const CHAT_BODY_MAX = 4000;

export const ChatMessageSchema = z.object({
  id: z.string().min(1).max(128),
  room: z.string().min(1),
  sender: z.string().min(1).max(320),
  senderName: z.string().min(1).max(200),
  body: z.string().min(1).max(CHAT_BODY_MAX),
  at: z.number().int().nonnegative(),
  replyTo: z.string().min(1).max(128).optional(),
  docId: z.string().min(1).max(64).optional(),
  page: z.number().int().nonnegative().optional(),
});
export type ChatMessage = z.infer<typeof ChatMessageSchema>;

export const HuddleChatPostRequestSchema = z
  .object({
    id: z.string().min(1).max(128).optional(),
    body: z.string().trim().min(1).max(CHAT_BODY_MAX),
    replyTo: z.string().min(1).max(128).optional(),
    docId: z.string().min(1).max(64).optional(),
    page: z.number().int().nonnegative().optional(),
  })
  .strict();
export type HuddleChatPostRequest = z.infer<typeof HuddleChatPostRequestSchema>;

export const HuddleChatListResponseSchema = z
  .object({
    messages: z.array(ChatMessageSchema),
    hasMore: z.boolean(),
  })
  .strict();
export type HuddleChatListResponse = z.infer<typeof HuddleChatListResponseSchema>;
