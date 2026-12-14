/** The chosen dev persona, kept per browser (dev builds only). */
export const PERSONA_KEY = "humanagi.dev.persona";

export function chosenPersonaId(): string | null {
  try {
    return localStorage.getItem(PERSONA_KEY);
  } catch {
    return null;
  }
}

export function choosePersona(id: string | null): void {
  try {
    if (id === null) localStorage.removeItem(PERSONA_KEY);
    else localStorage.setItem(PERSONA_KEY, id);
  } catch {
    // Storage refused: the choice lasts for this page only.
  }
}
