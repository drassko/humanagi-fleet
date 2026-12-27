import { Button, Checkbox, Dialog } from "@humanagi/design-system";
import type { PoiCandidate } from "@humanagi/shared/maps/editor";
import { useState } from "react";

export interface AddPoisDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  candidates: PoiCandidate[];
  /** Called with the ticked nodes; each becomes a POI named after its node. */
  onAdd: (nodeIds: number[]) => void;
}

/**
 * "Add POIs from named nodes" (F-15b TP §5, CUJ 1): named nodes without a POI, node 0 and
 * docks excluded; nodes not reachable from node 0 are listed and can't be ticked. Nothing is
 * stored for the unticked ones.
 */
export function AddPoisDialog({ open, onOpenChange, candidates, onAdd }: AddPoisDialogProps) {
  const [ticked, setTicked] = useState<Set<number>>(new Set());
  const close = (next: boolean) => {
    if (!next) setTicked(new Set());
    onOpenChange(next);
  };
  const reachable = candidates.filter((c) => c.reachable);
  return (
    <Dialog
      open={open}
      onOpenChange={close}
      title="Add POIs from named nodes"
      description="Each ticked node becomes a POI named after it. Give it an aim afterwards."
      footer={
        <>
          <Button onClick={() => close(false)}>Cancel</Button>
          <Button
            onClick={() => setTicked(new Set(reachable.map((c) => c.nodeId)))}
            {...(reachable.length === 0 ? { disabledReason: "No node can be added" } : {})}
          >
            Tick all
          </Button>
          <Button
            variant="primary"
            onClick={() => {
              onAdd([...ticked].sort((a, b) => a - b));
              close(false);
            }}
            {...(ticked.size === 0 ? { disabledReason: "Tick a node first" } : {})}
          >
            {`Add ${ticked.size} POI${ticked.size === 1 ? "" : "s"}`}
          </Button>
        </>
      }
    >
      {candidates.length === 0 ? (
        <p className="text-body text-hf-secondary">Every named node already has a POI.</p>
      ) : (
        <ul className="flex max-h-96 flex-col gap-2 overflow-y-auto">
          {candidates.map((c) => (
            <li key={c.nodeId} className="flex items-center gap-2 text-body text-hf-primary">
              {c.reachable ? (
                <Checkbox
                  aria-label={`Add node ${c.nodeId} ${c.name}`}
                  checked={ticked.has(c.nodeId)}
                  onCheckedChange={(on) =>
                    setTicked((s) => {
                      const next = new Set(s);
                      if (on) next.add(c.nodeId);
                      else next.delete(c.nodeId);
                      return next;
                    })
                  }
                />
              ) : null}
              <span className="font-data text-data">{c.nodeId}</span>
              <span>{c.name}</span>
              {c.reachable ? null : (
                <span className="text-small text-hf-secondary">Not reachable from node 0</span>
              )}
            </li>
          ))}
        </ul>
      )}
    </Dialog>
  );
}
