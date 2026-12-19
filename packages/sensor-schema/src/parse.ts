/**
 * Descriptor parsing (F-11, Technical Plan §2.1). YAML 1.2 core schema with
 * no aliases, no custom tags and no duplicate keys; JSON goes through the same
 * parser so a duplicate key is refused there too (`JSON.parse` keeps the last).
 */
import { parseDocument, visit } from "yaml";

export const MAX_DESCRIPTOR_BYTES = 64 * 1024;
export const MAX_DESCRIPTOR_DEPTH = 16;

/** A file that could not be read as a descriptor. Carries a message, never a pointer. */
export class DescriptorParseError extends Error {
  override readonly name = "DescriptorParseError";
}

export function parseDescriptor(text: string): unknown {
  if (new TextEncoder().encode(text).byteLength > MAX_DESCRIPTOR_BYTES) {
    throw new DescriptorParseError(`larger than ${MAX_DESCRIPTOR_BYTES / 1024} KiB`);
  }
  const doc = parseDocument(text, {
    uniqueKeys: true,
    customTags: [],
    strict: true,
    prettyErrors: false,
  });
  const problem = doc.errors[0] ?? doc.warnings[0];
  if (problem !== undefined) throw new DescriptorParseError(problem.message);
  let alias = false;
  visit(doc, {
    Alias() {
      alias = true;
      return visit.BREAK;
    },
  });
  if (alias) throw new DescriptorParseError("aliases are not allowed");
  const value: unknown = doc.toJS({ maxAliasCount: 0 });
  if (depthOf(value) > MAX_DESCRIPTOR_DEPTH) {
    throw new DescriptorParseError(`nested deeper than ${MAX_DESCRIPTOR_DEPTH} levels`);
  }
  return value;
}

function depthOf(value: unknown): number {
  if (value === null || typeof value !== "object") return 0;
  let deepest = 0;
  for (const child of Object.values(value)) deepest = Math.max(deepest, depthOf(child));
  return deepest + 1;
}
