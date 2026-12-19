/** Descriptor content hash (F-11, Technical Plan §2.1): SHA-256 over RFC 8785 canonical JSON. */
import { canonicalJson } from "@humanagi/shared/canonical-json";

export async function descriptorSha256(doc: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalJson(doc));
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}
