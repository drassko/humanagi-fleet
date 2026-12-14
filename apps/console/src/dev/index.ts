/**
 * Dev-only code (F-02, Technical Plan §6). main.tsx imports this only inside
 * an `import.meta.env.DEV` branch, and the build guard fails a production
 * build that contains any of it.
 */
import { NoPersonaChosen, type DevHooks } from "../shell/dev-hooks";
import type { MeSource } from "../shell/me";
import { personaById } from "./fixtures/synthetic/personas";
import { choosePersona, chosenPersonaId } from "./persona-store";
import { PersonaDialog, PersonaList } from "./PersonaPicker";

export { previewFeatures } from "./preview-features";

/** Answers /v1/me with the chosen persona; with none chosen, Signed out lists them. */
export const meSource: MeSource = () => {
  const id = chosenPersonaId();
  const persona = id === null ? undefined : personaById(id);
  if (persona === undefined) return Promise.reject(new NoPersonaChosen());
  return Promise.resolve(structuredClone(persona.me));
};

export const devHooks: DevHooks = {
  onSignOut: () => choosePersona(null),
  menuItems: (open) => [
    { type: "action", id: "dev-persona", label: "Dev persona…", onSelect: open },
  ],
  Overlay: PersonaDialog,
  SignedOutExtra: PersonaList,
};
