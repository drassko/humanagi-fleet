/**
 * The move tool (plan item 34): dragging a node moves it, snapped (not onto
 * itself); its height comes from the ground index (design §4). Node 0 moves
 * only after the page confirms (edit.ts refuses it otherwise).
 */
import { moveNode, type MapDocument } from "@humanagi/shared/maps/editor";
import type { HeightResolver } from "./add-node";
import { snapPoint } from "./snap";

export function moveTo(
  doc: MapDocument,
  id: number,
  x: number,
  y: number,
  height: HeightResolver,
  confirmed = false,
): { doc: MapDocument; choose: number[] | null; noGround: boolean } {
  const node = doc.nodes.find((n) => n.id === id);
  if (node === undefined) return { doc, choose: null, noGround: false };
  const s = snapPoint(doc, x, y, id);
  const h = height(s.x, s.y, node.z);
  return {
    doc: moveNode(doc, id, { x: s.x, y: s.y, z: h.z }, { confirmed, zSource: "ground_index" }),
    choose: h.choose,
    noGround: h.noGround,
  };
}
