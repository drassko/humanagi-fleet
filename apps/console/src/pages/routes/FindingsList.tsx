import { Icon } from "@humanagi/design-system";
import type { RouteFinding } from "@humanagi/shared/routes";
import { CircleSlash, Info } from "lucide-react";

/**
 * The validation list (F-17a TP §5, §7): blocking findings first, then warnings
 * and the notes that always show (closures, battery, capture time). Each with an
 * icon and a word, never colour alone.
 */
export function FindingsList({ findings }: { findings: readonly RouteFinding[] | null }) {
  if (findings === null) return null;
  const sorted = [...findings].sort((a, b) =>
    a.severity === b.severity ? 0 : a.severity === "blocks" ? -1 : 1,
  );
  return (
    <section aria-label="Validation" className="flex flex-col gap-2">
      <h2 className="text-h3 text-hf-primary">Validation</h2>
      <ul className="flex flex-col gap-1">
        {sorted.map((f, i) => (
          <li key={`${f.rule}-${i}`} className="flex items-start gap-2 text-small text-hf-primary">
            <span className="mt-1 text-hf-secondary">
              <Icon icon={f.severity === "blocks" ? CircleSlash : Info} />
            </span>
            <span>
              <span className="font-semibold">
                {f.severity === "blocks" ? "Blocks: " : "Note: "}
              </span>
              {f.message}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}
