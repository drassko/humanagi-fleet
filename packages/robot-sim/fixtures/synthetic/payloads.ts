// Synthetic upload payloads (CLAUDE.md §5.2, fixture policy): deterministic made-up bytes for the upload tests; nothing here is a real capture.
//
// F-12 (docs/designs/F-12-upload-integrity.md §11): sizes on either side of
// the 1 MiB chunk limit, a 20 MiB file for resume tests, and a small payload
// shaped like a JPEG (start and end markers only; it is not a decodable image).

export const MIB = 1024 * 1024;

/** `size` deterministic bytes, the same for the same seed on every run. */
export function syntheticBytes(size: number, seed = 1): Uint8Array {
  const out = new Uint8Array(size);
  let x = (seed * 2654435761) >>> 0 || 1;
  for (let i = 0; i < size; i += 1) {
    // xorshift32
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    out[i] = x & 0xff;
  }
  return out;
}

/** A small payload with JPEG start (FF D8 FF) and end (FF D9) markers around synthetic bytes. */
export function syntheticJpeg(size = 2048, seed = 7): Uint8Array {
  const out = syntheticBytes(size, seed);
  out.set([0xff, 0xd8, 0xff, 0xe0], 0);
  out.set([0xff, 0xd9], size - 2);
  return out;
}

/** The named payloads a scene's `capture` step can ask for as `synthetic:<name>`. */
export const PAYLOADS: Record<string, () => Uint8Array> = {
  "1b": () => syntheticBytes(1, 1),
  "1mib": () => syntheticBytes(MIB, 2),
  "1mib+1": () => syntheticBytes(MIB + 1, 3),
  "20mib": () => syntheticBytes(20 * MIB, 4),
  jpeg: () => syntheticJpeg(),
};
