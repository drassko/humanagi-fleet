// Synthetic test support: a stand-in for deck.gl in component tests (F-14a).
/**
 * Records every Deck made and the layers handed to it, without WebGL. Use with
 * `vi.mock("@deck.gl/core", () => import("../../test/fake-deck").then((m) => m.core))`
 * and the same for `@deck.gl/layers` with `m.layers`.
 */
export interface FakeDeckRecord {
  props: Record<string, unknown>;
  finalized: boolean;
}

export const decks: FakeDeckRecord[] = [];

export interface FakeLayer {
  kind: string;
  props: { id: string; data?: unknown[] };
}

class Deck {
  readonly record: FakeDeckRecord;
  constructor(props: Record<string, unknown>) {
    this.record = { props: { ...props }, finalized: false };
    decks.push(this.record);
  }
  setProps(props: Record<string, unknown>) {
    Object.assign(this.record.props, props);
  }
  finalize() {
    this.record.finalized = true;
  }
}
class OrthographicView {
  constructor(readonly props: unknown) {}
}
class OrthographicViewport {
  project([x, y]: number[]): number[] {
    return [x ?? 0, y ?? 0];
  }
}
export const core = { Deck, OrthographicView, OrthographicViewport };

const layer = (kind: string) =>
  class implements FakeLayer {
    readonly kind = kind;
    constructor(readonly props: { id: string; data?: unknown[] }) {}
  };
export const layers = {
  BitmapLayer: layer("bitmap"),
  LineLayer: layer("line"),
  PathLayer: layer("path"),
  ScatterplotLayer: layer("scatter"),
  SolidPolygonLayer: layer("polygon"),
  TextLayer: layer("text"),
};

/** The layer with `id` the last Deck holds. */
export function deckLayer(id: string): FakeLayer | undefined {
  const all = (decks.at(-1)?.props["layers"] ?? []) as (FakeLayer | null)[];
  return all.find((l) => l?.props.id === id) ?? undefined;
}
