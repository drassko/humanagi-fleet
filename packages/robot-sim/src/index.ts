// @humanagi/robot-sim: simulated robots for dev and CI (F-06).
export {
  SimRobot,
  missionFile,
  SIM_CAPABILITIES,
  type SimRobotOptions,
  type MissionSource,
  type RobotSetup,
} from "./robot.js";
export { robotIdentity, IdentityError, type RobotIdentity } from "./identity.js";
export { robotCredentials, linkServerCredentials, type TlsFiles } from "./tls.js";
export {
  readScene,
  runFleet,
  type FleetOptions,
  type ManifestRobot,
  type RunningFleet,
  type Scene,
  type SceneRobot,
} from "./fleet.js";
export { syntheticMission } from "./mission.js";
export { DeliveryHandler, fetchFile, loadSigningKey, type SimDelivery } from "./delivery.js";
export {
  Uploader,
  sendFile,
  ingestClient,
  probeIngest,
  MemoryFileStore,
  FolderFileStore,
  MAX_CHUNK_BYTES,
  type FileStore,
  type UploaderOptions,
  type UploadFault,
  type CaptureInput,
  type RunStatus,
  type StreamOutcome,
  type SendOptions,
} from "./upload.js";
export { ManifestBuilder, manifestFileId, type ManifestFile } from "./manifest.js";
export { MissionUploads } from "./mission-uploads.js";
export { ScriptUploads } from "./script.js";
export { capturesWith } from "./legacy-sensors.js";
export { GraphWalker, loadGraph, parseGraph, type WalkGraph, type WalkPose } from "./graph-walk.js";
