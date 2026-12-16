/**
 * Mutation ops — the unit of sync. One op corresponds to one undoable command
 * on the editor's command bus, so the client emits exactly one op per
 * `conductor` mutate (markup.draw → put, markup.delete → delete, …). Ops are the
 * only thing that changes persisted room state; `presence` is separate + ephemeral.
 *
 * Conflict resolution is LAST-WRITER-WINS per (docId, target):
 *   - `ts` is a Lamport timestamp (monotonic per client, advanced past any ts
 *     the client has seen), NOT wall-clock — so it's causal and clock-skew-proof.
 *   - ties break on `author` (stable string) for determinism across replicas.
 * A `delete` writes a tombstone; a `put` older than the tombstone can't
 * resurrect the markup (see sync-core LwwRegister).
 */
import { z } from "zod";
import { MarkupSchema, LayerSchema, PageOpSchema } from "./markup.ts";

/** Lamport stamp carried by every op. */
export const StampSchema = z.object({
  ts: z.number().int().nonnegative(),
  author: z.string().min(1),
});
export type Stamp = z.infer<typeof StampSchema>;

const stamp = { ts: z.number().int().nonnegative(), author: z.string().min(1) };

/** Add or replace a markup (LWW keyed by `markup.id`). */
export const PutOpSchema = z.object({
  kind: z.literal("put"),
  docId: z.string().min(1),
  markup: MarkupSchema,
  ...stamp,
});

/** Remove a markup (tombstone keyed by `id`). */
export const DeleteOpSchema = z.object({
  kind: z.literal("delete"),
  docId: z.string().min(1),
  id: z.string().min(1),
  ...stamp,
});

/** Replace the whole layer list for a doc (whole-list LWW). */
export const LayersOpSchema = z.object({
  kind: z.literal("layers"),
  docId: z.string().min(1),
  layers: z.array(LayerSchema),
  ...stamp,
});

/** A page-order change (reorder / rotate / insert / delete / combine / label). */
export const PagesOpSchema = z.object({
  kind: z.literal("pages"),
  docId: z.string().min(1),
  order: PageOpSchema,
  ...stamp,
});

export const MarkupOpSchema = z.discriminatedUnion("kind", [
  PutOpSchema,
  DeleteOpSchema,
  LayersOpSchema,
  PagesOpSchema,
]);
export type MarkupOp = z.infer<typeof MarkupOpSchema>;

export type PutOp = z.infer<typeof PutOpSchema>;
export type DeleteOp = z.infer<typeof DeleteOpSchema>;
export type LayersOp = z.infer<typeof LayersOpSchema>;
export type PagesOp = z.infer<typeof PagesOpSchema>;
