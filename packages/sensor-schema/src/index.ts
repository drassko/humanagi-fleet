/**
 * Sensor descriptors (F-11, D-15, ADR-0015): parse, validate, hash and compare.
 * No file system access here; `@humanagi/sensor-schema/node` reads directories.
 */
export * from "./types.js";
export {
  DescriptorParseError,
  MAX_DESCRIPTOR_BYTES,
  MAX_DESCRIPTOR_DEPTH,
  parseDescriptor,
} from "./parse.js";
export {
  covered,
  validateCalibration,
  validateDescriptor,
  validateSnapshot,
  type Issue,
  type ValidationResult,
} from "./validate.js";
export { descriptorSha256 } from "./hash.js";
export {
  compareVersions,
  LOCAL_PREFIX,
  planImport,
  type Comparison,
  type ImportPlan,
} from "./compat.js";
