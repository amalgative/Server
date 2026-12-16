/**
 * Vendored markup / layer schema — KEEP IN SYNC WITH THE EDITOR.
 *
 * Source of truth is the client:
 *   amalgative_editor_2/src/engine/scene/markup.ts   (Markup, MarkupStyle, MarkupMeta)
 *   amalgative_editor_2/src/engine/scene/layer.ts     (Layer)
 *
 * The server does NOT need to model every markup variant exhaustively — it only
 * enforces the structural invariants every markup shares (a stable `id`, a
 * `type`, a `page`, a `layerId`, and the core style/meta fields used for LWW
 * conflict resolution + attribution) and PASSES THROUGH the type-specific
 * geometry untouched (`.passthrough()`). That makes the wire format
 * forward-compatible: the editor can add a new markup type or field without a
 * server deploy, and the bytes round-trip straight back into a `.amed` file.
 *
 * `SCHEMA_VERSION` is bumped only when a change would make old + new clients
 * disagree about the *invariants below* (not about a passthrough field). A
 * `hello` carrying a different major version is rejected with `schema_mismatch`
 * rather than silently corrupting a room.
 */
import { z } from "zod";

/** Bump the MAJOR when the invariant fields below change incompatibly. */
export const SCHEMA_VERSION = "1.0.0";
export const SCHEMA_MAJOR = 1;

/** A 2D point in canonical PDF space (Y-up). */
export const PointSchema = z.object({ x: z.number(), y: z.number() });
export type Point = z.infer<typeof PointSchema>;

export const LineStyleSchema = z.enum([
  "solid",
  "dashed",
  "dotted",
  "dashdot",
  "longdash",
  "longdashdot",
  "cloud",
]);

/**
 * The style + meta fields the server actually reads. Everything else a markup
 * carries (arrowHead, labelPos, waypoints, …) is preserved by `.passthrough()`
 * on the markup object below — we validate the invariants, not the whole model.
 */
const StyleCore = {
  strokeColor: z.string(),
  strokeWidth: z.number(),
  strokeOpacity: z.number(),
  fillColor: z.string().nullable(),
  fillOpacity: z.number(),
  lineStyle: LineStyleSchema,
};

const MetaCore = {
  /** Attribution — also the tie-break identity for concurrent edits. */
  author: z.string(),
  createdAt: z.number(),
  subject: z.string(),
  locked: z.boolean().optional(),
  hidden: z.boolean().optional(),
  groupId: z.string().optional(),
};

/**
 * A markup: the shared invariants, plus any type-specific fields (kept). We do
 * NOT hard-enum `type` — a client on a newer catalog can introduce a symbol or
 * measurement type the server has never heard of and it still syncs.
 */
export const MarkupSchema = z
  .object({
    id: z.string().min(1),
    type: z.string().min(1),
    page: z.number().int().nonnegative(),
    layerId: z.string().nullable(),
    ...StyleCore,
    ...MetaCore,
  })
  .passthrough();
export type Markup = z.infer<typeof MarkupSchema>;
export type MarkupId = string;

/** Markup layer (flat) — mirrors the editor's `Layer`. */
export const LayerSchema = z.object({
  id: z.string(),
  name: z.string(),
  visible: z.boolean(),
  locked: z.boolean(),
  printable: z.boolean(),
  colorHint: z.string().optional(),
});
export type Layer = z.infer<typeof LayerSchema>;

/**
 * A page-order operation on a document — reorder / rotate / insert-blank /
 * delete / combine. Body is passthrough for the same forward-compat reason;
 * `kind` names the page op so the client + a `.amed` writer can replay it.
 */
export const PageOpSchema = z
  .object({
    kind: z.enum(["reorder", "rotate", "insert", "delete", "combine", "label"]),
  })
  .passthrough();
export type PageOp = z.infer<typeof PageOpSchema>;
