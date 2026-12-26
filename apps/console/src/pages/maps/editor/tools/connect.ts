/**
 * The connect tool (plan item 34): the first node clicked is held, the second
 * joins them with an edge; clicking an already connected pair, or the same
 * node, does nothing but release the held node.
 */
import { connect, type MapDocument } from "@humanagi/shared/maps/editor";

export function connectStep(
  doc: MapDocument,
  held: number | null,
  clicked: number,
): { doc: MapDocument; held: number | null } {
  if (held === null) return { doc, held: clicked };
  if (held === clicked) return { doc, held: null };
  const exists = doc.edges.some(
    (e) => (e.a === held && e.b === clicked) || (e.a === clicked && e.b === held),
  );
  return { doc: exists ? doc : connect(doc, held, clicked), held: null };
}
