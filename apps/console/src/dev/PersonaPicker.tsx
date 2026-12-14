import { Button, Dialog, Field, Select } from "@humanagi/design-system";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { reloadPage } from "../shell/states/states";
import { PERSONAS } from "./fixtures/synthetic/personas";
import { choosePersona, chosenPersonaId } from "./persona-store";

const OPTIONS = PERSONAS.map((persona) => ({ value: persona.id, label: persona.label }));

/** "Dev persona…": switch persona without leaving the page (dev builds only). */
export function PersonaDialog({
  isOpen,
  onOpenChange,
}: {
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const [value, setValue] = useState<string | null>(chosenPersonaId());
  return (
    <Dialog
      open={isOpen}
      onOpenChange={onOpenChange}
      title="Dev persona"
      description="Dev builds only: answer /v1/me as this person."
      footer={
        <>
          <Button onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button
            variant="primary"
            onClick={() => {
              choosePersona(value);
              onOpenChange(false);
              void queryClient.invalidateQueries({ queryKey: ["me"] });
            }}
          >
            Switch persona
          </Button>
        </>
      }
    >
      <Field label="Persona">
        <Select options={OPTIONS} value={value} onValueChange={setValue} />
      </Field>
    </Dialog>
  );
}

/** On the dev Signed out page: sign in as one of the personas. */
export function PersonaList() {
  return (
    <section aria-labelledby="dev-personas" className="flex flex-col gap-2">
      <h2 id="dev-personas" className="text-label text-hf-secondary">
        Dev personas
      </h2>
      <ul className="flex flex-col gap-1">
        {PERSONAS.map((persona) => (
          <li key={persona.id}>
            <Button
              variant="ghost"
              onClick={() => {
                choosePersona(persona.id);
                reloadPage("/");
              }}
            >
              {persona.label}
            </Button>
          </li>
        ))}
      </ul>
    </section>
  );
}
