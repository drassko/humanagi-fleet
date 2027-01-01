/**
 * The closed list of audit actions (F-05, Technical Plan §5). Every audited
 * change names one of these; each has its target kind, the stages it may be
 * written with, and the shape of its `details` (IDs and fixed values only,
 * Technical Plan §3). Later items add their actions here.
 */
import { Type, type Static, type TObject } from "typebox";

export const STAGES = [
  "done",
  "requested",
  "succeeded",
  "failed",
  // F-08: a robot's answers, and a command that expired unconfirmed, close a
  // command's `requested` row (ADR-0035 amendment).
  "accepted",
  "rejected",
  "completed",
  "expired",
] as const;

/** The stages that close a `requested` row and carry its sequence number. */
export const OUTCOME_STAGES = [
  "succeeded",
  "failed",
  "accepted",
  "rejected",
  "completed",
  "expired",
] as const;
export type Stage = (typeof STAGES)[number];

export interface ActionSpec {
  targetKind: string;
  stages: readonly Stage[];
  details: TObject;
}

const Digits = Type.String({ pattern: "^[0-9]+$" });
const Uuid = Type.String({
  pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$",
});
const Sha256Hex = Type.String({ pattern: "^[0-9a-f]{64}$" });
const Alias = Type.String({ pattern: "^[a-z0-9][a-z0-9-]{0,62}$" });
/**
 * What wrote a platform row: a bootstrap command (F-04, Technical Plan §8) or
 * a console request served by the provisioning broker (F-39). The field keeps
 * its name, `command`, for compatibility; the console values are additive.
 */
const Command = Type.Union([
  Type.Literal("platform:create-super-admin"),
  Type.Literal("tenant:create"),
  Type.Literal("person:reset-credentials"),
  Type.Literal("tenant:set-email-domains"),
  Type.Literal("console:create-tenant"),
  Type.Literal("console:invite-tenant-admin"),
  // F-11 (Technical Plan §5): the sensor host commands. `sensor:list` writes nothing.
  Type.Literal("catalogue:import"),
  Type.Literal("sensor:register-unit"),
  Type.Literal("sensor:register-kit"),
  Type.Literal("sensor:assign"),
  Type.Literal("sensor:withdraw"),
  Type.Literal("sensor:retire"),
]);
/** The single type for an audit source (`details.command`). */
export type CommandSource = Static<typeof Command>;
/** Tenant roles, as stored in app.role_grants.role. */
const Role = Type.Union([
  Type.Literal("tenant_admin"),
  Type.Literal("site_manager"),
  Type.Literal("operator"),
  Type.Literal("analyst"),
  Type.Literal("viewer"),
]);
const SiteOrAll = Type.Union([Uuid, Type.Null()]);
/** F-07: a robot's role, a lowercase hex string, a UTC time, and why an enrollment was refused. */
const RobotRole = Type.Union([Type.Literal("inspection"), Type.Literal("guide")]);
const Hex = Type.String({ pattern: "^[0-9a-f]+$", maxLength: 64 });
const IsoTime = Type.String({ pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z$" });
const EnrollmentRefusal = Type.Union(
  [
    "wrong-secret",
    "token-expired",
    "token-cancelled",
    "token-used",
    "key-mismatch",
    "certificate-ended",
    "robot-retired",
    "tenant-not-active",
    "csr-invalid",
    "key-type-unsupported",
  ].map((r) => Type.Literal(r)),
);
/** A hash of a Keycloak subject: an account with no person row is named without its ID. */
const SubjectHash = Type.String({ pattern: "^[0-9a-f]{16}$" });
const OUTSIDE = ["requested", "succeeded", "failed"] as const;
/** F-08: the seven v1 verbs, and the v1 reject reasons and mission results, as stored names. */
const Verb = Type.Union(
  ["dispatch", "pause", "resume", "skip_poi", "end_mission", "stop_request", "reset"].map((v) =>
    Type.Literal(v),
  ),
);
const RejectReasonName = Type.Union(
  [
    "expired",
    "unsupported",
    "not_allowed_in_state",
    "revision_mismatch",
    "unknown_mission",
    "invalid",
    "robot_error",
    "unspecified",
  ].map((r) => Type.Literal(r)),
);
// The v1 MissionResult names (packages/proto, common.proto), lower-cased, as
// robot-link records them; a value a newer robot adds is left out, not stored.
const MissionResultName = Type.Union(
  [
    "unspecified",
    "done",
    "done_charging",
    "done_charge_failed",
    "cancelled",
    "failed_prepare",
    "failed_relocate",
    "failed_navigation",
    "failed_finish",
  ].map((r) => Type.Literal(r)),
);
// F-10: the latched error a reset clears, copied from presence by api. The v1
// ErrorReason names, lower-cased; a value a newer robot adds is left out.
const ErrorReasonName = Type.Union(
  [
    "stop_request",
    "position_lost",
    "recovery_failed",
    "nav_link_failure",
    "internal_check_failed",
    "other",
  ].map((r) => Type.Literal(r)),
);
const Invitation = Type.Object(
  {
    invitation_id: Uuid,
    roles: Type.Array(Role, { maxItems: 20 }),
    site_ids: Type.Array(SiteOrAll, { maxItems: 20 }),
  },
  { additionalProperties: false },
);

/** F-11 (Technical Plan §8): sensor descriptors, units and kits. */
const DescriptorId = Type.String({ pattern: "^[a-z0-9]+(\\.[a-z0-9-]+)+$", maxLength: 100 });
const DescriptorVersion = Type.String({ pattern: "^[0-9]+\\.[0-9]+$" });
const Sha256 = Type.String({ pattern: "^[0-9a-f]{64}$" });
/** F-13: why a map import failed (design §3, the worker's and the sweep's reasons, and the site codes). */
const MapFailureReason = Type.Union([
  Type.Literal("upload_mismatch"),
  Type.Literal("pcd_invalid"),
  Type.Literal("frame_mismatch"),
  Type.Literal("processing_error"),
  Type.Literal("expired"),
  Type.Literal("import_in_progress"),
  Type.Literal("map_on_other_site"),
  Type.Literal("replaced_map"),
  Type.Literal("map_id_conflict"),
  Type.Literal("second_graph"),
  Type.Literal("already_current"),
  // F-15a (plan item 5): the import's editor checks and the publish's reasons.
  Type.Literal("map_changed"),
  Type.Literal("map_not_current"),
  Type.Literal("remap_unconfirmed"),
  Type.Literal("remap_counts_changed"),
  Type.Literal("edits_present"),
  Type.Literal("use_robot_review"),
  Type.Literal("no_ground"),
  Type.Literal("ground_index_missing"),
  Type.Literal("read_back_mismatch"),
  // F-15b (TP §6): a poi_id already placed on another site.
  Type.Literal("poi_other_site"),
]);
/** F-15a: a finding's identity, the rule plus one element (design §5). */
const FindingIdentity = Type.String({ pattern: "^[a-z_]{1,40}:[A-Za-z0-9:-]{1,80}$" });
const ZoneCount = Type.Integer({ minimum: 0, maximum: 100_000 });
const Origin = Type.Union([Type.Literal("release"), Type.Literal("operator")]);
const IdentifierKind = Type.Union([Type.Literal("vendor_serial"), Type.Literal("asset_tag")]);
const KitLabel = Type.String({ minLength: 1, maxLength: 64 });
const Major = Type.Integer({ minimum: 1 });
const MemberCount = Type.Integer({ minimum: 0, maximum: 16 });
/** The one free-text field: a host command's `--performed-by` label (never an identity). */
const PerformedBy = Type.String({ minLength: 1, maxLength: 100 });
const DetachReason = Type.Union([
  Type.Literal("detached"),
  Type.Literal("robot_retired"),
  Type.Literal("platform_withdrawn"),
]);

export const AUDIT_ACTIONS = {
  // Row 1 of every chain. A tenant chain records the platform row that opened it.
  "audit.chain.opened": {
    targetKind: "tenant",
    stages: ["done"],
    details: Type.Object({ opened_seq: Type.Optional(Digits) }, { additionalProperties: false }),
  },
  // The platform row written when a tenant chain is opened.
  "audit.tenant_chain.opened": {
    targetKind: "tenant",
    stages: ["done"],
    details: Type.Object({}, { additionalProperties: false }),
  },
  // F-04 (Technical Plan §13). Platform-chain actions are written by the
  // bootstrap commands as actor `system`, with the command's name in details.
  "platform.tenant.requested": {
    targetKind: "tenant",
    stages: ["requested", "succeeded", "failed"],
    details: Type.Object({ command: Command, alias: Alias }, { additionalProperties: false }),
  },
  "platform.tenant.registered": {
    targetKind: "tenant",
    stages: ["done"],
    details: Type.Object(
      { command: Command, tenant_id: Uuid, org_id: Type.String({ maxLength: 64 }) },
      { additionalProperties: false },
    ),
  },
  "platform.tenant.created": {
    targetKind: "tenant",
    stages: ["done"],
    details: Type.Object({ command: Command, tenant_id: Uuid }, { additionalProperties: false }),
  },
  "platform.tenant_admin.invited": {
    targetKind: "person",
    stages: ["requested", "succeeded", "failed"],
    details: Type.Object({ command: Command, tenant_id: Uuid }, { additionalProperties: false }),
  },
  "platform.super_admin.invited": {
    targetKind: "person",
    stages: ["requested", "succeeded", "failed"],
    details: Type.Object({ command: Command }, { additionalProperties: false }),
  },
  "platform.super_admin.granted": {
    targetKind: "person",
    stages: ["done"],
    details: Type.Object({ command: Command, person_id: Uuid }, { additionalProperties: false }),
  },
  "platform.credentials.reset": {
    targetKind: "person",
    stages: ["requested", "succeeded", "failed"],
    details: Type.Object({ command: Command, person_id: Uuid }, { additionalProperties: false }),
  },
  "platform.person.provisioned": {
    targetKind: "person",
    stages: ["done"],
    details: Type.Object(
      { command: Command, person_id: Uuid, tenant_id: Type.Optional(Uuid) },
      { additionalProperties: false },
    ),
  },
  // Written inside app.provision_tenant_admin (the migration), listed here so
  // the closed list names every action in the log.
  "users.membership.created": {
    targetKind: "membership",
    stages: ["done"],
    details: Type.Object({ tenant_id: Uuid, person_id: Uuid }, { additionalProperties: false }),
  },
  // F-04 wrote only tenant_admin with tenant_id; F-31 widens it to any role
  // with an optional site (Technical Plan §9). Additive: old rows still match.
  "users.role_grant.granted": {
    targetKind: "role_grant",
    stages: ["done"],
    details: Type.Object(
      {
        tenant_id: Type.Optional(Uuid),
        person_id: Uuid,
        role: Role,
        site_id: Type.Optional(SiteOrAll),
      },
      { additionalProperties: false },
    ),
  },
  // F-31: users, roles and sites (Technical Plan §9).
  "sites.site.created": {
    targetKind: "site",
    stages: ["done"],
    details: Type.Object({ site_id: Uuid }, { additionalProperties: false }),
  },
  "sites.site.updated": {
    targetKind: "site",
    stages: ["done"],
    details: Type.Object({ site_id: Uuid }, { additionalProperties: false }),
  },
  "sites.site.deleted": {
    targetKind: "site",
    stages: ["done"],
    details: Type.Object({ site_id: Uuid }, { additionalProperties: false }),
  },
  "users.invitation.created": { targetKind: "membership", stages: OUTSIDE, details: Invitation },
  "users.invitation.reissued": { targetKind: "membership", stages: OUTSIDE, details: Invitation },
  "users.invitation.expired": {
    targetKind: "membership",
    stages: ["done"],
    details: Type.Object({ invitation_id: Uuid }, { additionalProperties: false }),
  },
  "users.invitation.code_voided": {
    targetKind: "membership",
    stages: OUTSIDE,
    details: Type.Object({ invitation_id: Uuid }, { additionalProperties: false }),
  },
  "users.invitation.discarded": {
    targetKind: "person",
    stages: OUTSIDE,
    details: Type.Object({ subject_hash: SubjectHash }, { additionalProperties: false }),
  },
  "users.membership.activated": {
    targetKind: "membership",
    stages: ["done"],
    details: Type.Object({ person_id: Uuid }, { additionalProperties: false }),
  },
  "users.membership.suspended": {
    targetKind: "membership",
    stages: ["done"],
    details: Type.Object({ person_id: Uuid }, { additionalProperties: false }),
  },
  "users.membership.reactivated": {
    targetKind: "membership",
    stages: ["done"],
    details: Type.Object({ person_id: Uuid }, { additionalProperties: false }),
  },
  "users.membership.removed": {
    targetKind: "membership",
    stages: OUTSIDE,
    details: Type.Object(
      {
        person_id: Uuid,
        roles: Type.Array(Role, { maxItems: 50 }),
        site_ids: Type.Array(SiteOrAll, { maxItems: 50 }),
      },
      { additionalProperties: false },
    ),
  },
  "users.role_grant.revoked": {
    targetKind: "role_grant",
    stages: ["done"],
    details: Type.Object(
      { person_id: Uuid, role: Role, site_id: SiteOrAll },
      { additionalProperties: false },
    ),
  },
  "users.org_membership.removed": {
    targetKind: "person",
    stages: OUTSIDE,
    details: Type.Object({ subject_hash: SubjectHash }, { additionalProperties: false }),
  },
  "platform.tenant.email_domains_set": {
    targetKind: "tenant",
    stages: ["done"],
    details: Type.Object(
      { command: Command, domain_count: Type.Integer({ minimum: 0, maximum: 100 }) },
      { additionalProperties: false },
    ),
  },
  // F-39: written inside app.prov_invite_tenant_admin as actor system;
  // platform_seq is the platform `requested` row that names the super admin.
  "users.tenant_admin.platform_invited": {
    targetKind: "membership",
    stages: ["done"],
    details: Type.Object(
      {
        invitation_id: Uuid,
        person_id: Uuid,
        platform_seq: Digits,
        outcome: Type.Union([Type.Literal("invited"), Type.Literal("renewed")]),
      },
      { additionalProperties: false },
    ),
  },
  // F-07: robots, enrollment tokens and certificates (Technical Plan §11). The
  // target is the robot; details hold IDs and fixed values only, never a token.
  "robots.robot.registered": {
    targetKind: "robot",
    stages: ["done"],
    details: Type.Object(
      { site_id: Uuid, model_id: Uuid, role: RobotRole },
      { additionalProperties: false },
    ),
  },
  "robots.robot.updated": {
    targetKind: "robot",
    stages: ["done"],
    details: Type.Object(
      {
        fields: Type.Array(Type.Union([Type.Literal("name"), Type.Literal("legacy_name")]), {
          maxItems: 2,
        }),
      },
      { additionalProperties: false },
    ),
  },
  "robots.robot.moved": {
    targetKind: "robot",
    stages: ["done"],
    details: Type.Object({ from_site_id: Uuid, to_site_id: Uuid }, { additionalProperties: false }),
  },
  "robots.robot.retired": {
    targetKind: "robot",
    stages: ["done"],
    details: Type.Object(
      { site_id: Uuid, certificate_id: Type.Union([Uuid, Type.Null()]) },
      { additionalProperties: false },
    ),
  },
  "robots.token.issued": {
    targetKind: "robot",
    stages: ["done"],
    details: Type.Object(
      {
        token_id: Uuid,
        expires_at: IsoTime,
        cancelled_token_id: Type.Union([Uuid, Type.Null()]),
      },
      { additionalProperties: false },
    ),
  },
  "robots.token.cancelled": {
    targetKind: "robot",
    stages: ["done"],
    details: Type.Object({ token_id: Uuid }, { additionalProperties: false }),
  },
  "robots.certificate.issued": {
    targetKind: "robot",
    stages: ["done"],
    details: Type.Object(
      {
        certificate_id: Uuid,
        serial_hex: Hex,
        fingerprint_sha256: Hex,
        not_after: IsoTime,
        token_id: Uuid,
        superseded_certificate_id: Type.Union([Uuid, Type.Null()]),
      },
      { additionalProperties: false },
    ),
  },
  "robots.certificate.revoked": {
    targetKind: "robot",
    stages: ["done"],
    details: Type.Object(
      { certificate_id: Uuid, cancelled_token_id: Type.Union([Uuid, Type.Null()]) },
      { additionalProperties: false },
    ),
  },
  "robots.enrollment.refused": {
    targetKind: "robot",
    stages: ["done"],
    details: Type.Object(
      { token_id: Uuid, reason: EnrollmentRefusal },
      { additionalProperties: false },
    ),
  },
  // F-08 (§7): a command to a robot. `requested` is written with the command
  // row; the robot's answers and the expiry close it.
  "robots.command.issued": {
    targetKind: "robot",
    stages: ["requested", "accepted", "rejected", "completed", "expired"],
    details: Type.Object(
      {
        command_id: Uuid,
        verb: Verb,
        ttl_ms: Type.Integer({ minimum: 1, maximum: 60_000 }),
        reject_reason: Type.Optional(RejectReasonName),
        mission_result: Type.Optional(MissionResultName),
        // F-10 (Technical Plan §6): on a reset's `requested` row, the reason and
        // time of the error it names, read from presence in the same transaction.
        error_reason: Type.Optional(ErrorReasonName),
        error_since: Type.Optional(IsoTime),
      },
      { additionalProperties: false },
    ),
  },
  // F-18a (design §5, §10): a route dispatch (actor the person), the robot's
  // confirmed write of the offered files and a dispatched run's failure (actor
  // system, from robot-link). Target: the run (app.mission_runs).
  "missions.run.dispatched": {
    targetKind: "mission_run",
    stages: ["done"],
    details: Type.Object(
      {
        site_id: Uuid,
        robot_id: Uuid,
        route_version_id: Uuid,
        map_version_id: Uuid,
        delivery_id: Uuid,
        command_id: Uuid,
        thermal_range: Type.Optional(Type.String({ minLength: 1, maxLength: 32 })),
        mission_sha256: Sha256Hex,
        graph_sha256: Sha256Hex,
        key_id: Type.String({ pattern: "^[0-9a-f]{16}$" }),
      },
      { additionalProperties: false },
    ),
  },
  "missions.run.delivery_written": {
    targetKind: "mission_run",
    stages: ["done"],
    details: Type.Object({ robot_id: Uuid, delivery_id: Uuid }, { additionalProperties: false }),
  },
  "missions.run.failed": {
    targetKind: "mission_run",
    stages: ["done"],
    details: Type.Object(
      {
        robot_id: Uuid,
        reason: Type.String({ pattern: "^[a-z_]{1,48}$" }),
        delivery_id: Type.Optional(Uuid),
      },
      { additionalProperties: false },
    ),
  },
  // F-11 (Technical Plan §8). Platform rows come from the sensor host commands
  // (actor `system`); `assigned` and `withdrawn` are also written on the
  // tenant's chain by the platform functions, with `platform_seq` naming the
  // platform row. One details object serves both chains.
  "sensors.descriptor.imported": {
    targetKind: "sensor_descriptor",
    stages: ["done"],
    details: Type.Object(
      {
        command: Command,
        id: DescriptorId,
        version: DescriptorVersion,
        origin: Origin,
        sha256: Sha256,
        performed_by: Type.Optional(PerformedBy),
      },
      { additionalProperties: false },
    ),
  },
  "sensors.unit.registered": {
    targetKind: "sensor_unit",
    stages: ["done"],
    details: Type.Object(
      {
        command: Command,
        type_id: DescriptorId,
        type_major: Major,
        identifier_kind: IdentifierKind,
        performed_by: Type.Optional(PerformedBy),
      },
      { additionalProperties: false },
    ),
  },
  "sensors.unit.retired": {
    targetKind: "sensor_unit",
    stages: ["done"],
    details: Type.Object(
      { command: Command, performed_by: Type.Optional(PerformedBy) },
      { additionalProperties: false },
    ),
  },
  "sensors.platform_unit.registered": {
    targetKind: "sensor_platform_unit",
    stages: ["done"],
    details: Type.Object(
      {
        command: Command,
        type_id: DescriptorId,
        type_major: Major,
        label: KitLabel,
        member_count: MemberCount,
        performed_by: Type.Optional(PerformedBy),
      },
      { additionalProperties: false },
    ),
  },
  "sensors.platform_unit.retired": {
    targetKind: "sensor_platform_unit",
    stages: ["done"],
    details: Type.Object(
      {
        command: Command,
        released_members: MemberCount,
        performed_by: Type.Optional(PerformedBy),
      },
      { additionalProperties: false },
    ),
  },
  "sensors.platform_unit.assigned": {
    targetKind: "sensor_platform_unit",
    stages: ["done"],
    details: Type.Object(
      {
        command: Type.Optional(Command),
        tenant_id: Type.Optional(Uuid),
        performed_by: Type.Optional(PerformedBy),
        assignment_id: Type.Optional(Uuid),
        platform_seq: Type.Optional(Digits),
      },
      { additionalProperties: false },
    ),
  },
  "sensors.platform_unit.withdrawn": {
    targetKind: "sensor_platform_unit",
    stages: ["done"],
    details: Type.Object(
      {
        command: Type.Optional(Command),
        tenant_id: Type.Optional(Uuid),
        performed_by: Type.Optional(PerformedBy),
        assignment_id: Type.Optional(Uuid),
        platform_seq: Type.Optional(Digits),
      },
      { additionalProperties: false },
    ),
  },
  "sensors.platform_unit.attached": {
    targetKind: "robot",
    stages: ["done"],
    details: Type.Object({ assignment_id: Uuid, site_id: Uuid }, { additionalProperties: false }),
  },
  "sensors.platform_unit.detached": {
    targetKind: "robot",
    stages: ["done"],
    details: Type.Object(
      { assignment_id: Uuid, reason: DetachReason },
      { additionalProperties: false },
    ),
  },
  // F-13 (design §10): map imports and versions. `maps.import.requested` is
  // written by `api` with the import row; its outcome is written later by the
  // worker or the expiry sweep, as the system, with `correlates_seq` naming the
  // request and the requester in `requested_by` (on_behalf_of is for support
  // access only).
  "maps.import.requested": {
    targetKind: "map_import",
    stages: ["requested", "succeeded", "failed"],
    details: Type.Object(
      {
        site_id: Uuid,
        pcd_sha256: Sha256,
        graph_sha256: Sha256,
        requested_by: Type.Optional(Uuid),
        version_number: Type.Optional(Type.Integer({ minimum: 1 })),
        failure_reason: Type.Optional(MapFailureReason),
      },
      { additionalProperties: false },
    ),
  },
  "maps.import.uploaded": {
    targetKind: "map_import",
    stages: ["done"],
    details: Type.Object({ site_id: Uuid }, { additionalProperties: false }),
  },
  "maps.import.cancelled": {
    targetKind: "map_import",
    stages: ["done"],
    details: Type.Object({ site_id: Uuid }, { additionalProperties: false }),
  },
  "maps.version.made_current": {
    targetKind: "map_version",
    stages: ["done"],
    details: Type.Object(
      {
        site_id: Uuid,
        map_id: Uuid,
        from_number: Type.Integer({ minimum: 1 }),
        new_number: Type.Integer({ minimum: 1 }),
      },
      { additionalProperties: false },
    ),
  },
  "maps.cloud.exported": {
    targetKind: "map_version",
    stages: ["done"],
    details: Type.Object(
      { site_id: Uuid, number: Type.Integer({ minimum: 1 }), sha256: Sha256 },
      { additionalProperties: false },
    ),
  },
  // F-15a (plan item 5): the editor's drafts, publishes, rollbacks, handovers,
  // robot reviews and re-map confirmations. `maps.publish.requested` is written
  // by `api`; its outcome by the worker's commit or fail function, or the sweep,
  // as the system, with `correlates_seq` naming the request.
  "maps.draft.opened": {
    targetKind: "map",
    stages: ["done"],
    details: Type.Object({ site_id: Uuid, base_version_id: Uuid }, { additionalProperties: false }),
  },
  "maps.draft.taken_over": {
    targetKind: "map",
    stages: ["done"],
    details: Type.Object(
      {
        site_id: Uuid,
        previous_holder_id: Type.Union([Uuid, Type.Null()]),
        fencing: Type.Integer({ minimum: 1 }),
      },
      { additionalProperties: false },
    ),
  },
  "maps.draft.discarded": {
    targetKind: "map",
    stages: ["done"],
    details: Type.Object(
      { site_id: Uuid, reason: Type.Union([Type.Literal("person"), Type.Literal("remap")]) },
      { additionalProperties: false },
    ),
  },
  "maps.publish.requested": {
    targetKind: "map_publish",
    stages: ["requested", "succeeded", "failed"],
    details: Type.Object(
      {
        site_id: Uuid,
        map_id: Uuid,
        base_version_id: Type.Optional(Uuid),
        acknowledged: Type.Optional(Type.Array(FindingIdentity, { maxItems: 10_000 })),
        old_zone_ids: Type.Optional(Type.Array(Uuid, { maxItems: 10_000 })),
        requested_by: Type.Optional(Uuid),
        version_number: Type.Optional(Type.Integer({ minimum: 1 })),
        failure_reason: Type.Optional(MapFailureReason),
        // F-15b (plan item 2): POIs added, changed and removed against the draft's base version.
        pois_added: Type.Optional(ZoneCount),
        pois_changed: Type.Optional(ZoneCount),
        pois_removed: Type.Optional(ZoneCount),
        // F-15d (TP §8): POIs in both versions whose capture settings differ.
        poi_settings_changed: Type.Optional(ZoneCount),
      },
      { additionalProperties: false },
    ),
  },
  "maps.version.rolled_back": {
    targetKind: "map",
    stages: ["done"],
    details: Type.Object(
      { site_id: Uuid, version_number: Type.Integer({ minimum: 1 }) },
      { additionalProperties: false },
    ),
  },
  "maps.handover.exported": {
    targetKind: "map_handover",
    stages: ["done"],
    details: Type.Object(
      {
        site_id: Uuid,
        robot_id: Uuid,
        version_number: Type.Integer({ minimum: 1 }),
        window_start: Type.Integer({ minimum: 0 }),
      },
      { additionalProperties: false },
    ),
  },
  "maps.review.created": {
    targetKind: "robot_review",
    stages: ["done"],
    details: Type.Object(
      {
        site_id: Uuid,
        robot_id: Uuid,
        base_version_id: Uuid,
        base_source: Type.Union([
          Type.Literal("stamp"),
          Type.Literal("handover"),
          Type.Literal("chosen"),
        ]),
      },
      { additionalProperties: false },
    ),
  },
  "maps.review.accepted": {
    targetKind: "robot_review",
    stages: ["done"],
    details: Type.Object(
      {
        site_id: Uuid,
        accepted: Type.Array(Type.String({ pattern: "^[a-z]+:[A-Za-z0-9:_-]{1,80}$" }), {
          maxItems: 10_000,
        }),
        renumbered: Type.Record(Type.String({ pattern: "^[0-9]+$" }), Type.Integer({ minimum: 0 })),
      },
      { additionalProperties: false },
    ),
  },
  "maps.review.dismissed": {
    targetKind: "robot_review",
    stages: ["done"],
    details: Type.Object(
      { site_id: Uuid, no_change: Type.Boolean() },
      { additionalProperties: false },
    ),
  },
  "maps.remap.confirmed": {
    targetKind: "map_import",
    stages: ["done"],
    details: Type.Object(
      {
        site_id: Uuid,
        old_map_id: Uuid,
        zones: ZoneCount,
        docks: ZoneCount,
        notes: ZoneCount,
        // F-15b: optional, so imports that send no POI count still pass.
        pois: Type.Optional(ZoneCount),
      },
      { additionalProperties: false },
    ),
  },
  // F-17a (plan item 5): routes, their drafts and versions, and the system's flag when a
  // stored validity answer is needs_replan (written by app.route_validity_put).
  "routes.route.created": {
    targetKind: "route",
    stages: ["done"],
    details: Type.Object({ site_id: Uuid, name: Type.String() }, { additionalProperties: false }),
  },
  "routes.route.renamed": {
    targetKind: "route",
    stages: ["done"],
    details: Type.Object({ site_id: Uuid, name: Type.String() }, { additionalProperties: false }),
  },
  "routes.route.deleted": {
    targetKind: "route",
    stages: ["done"],
    details: Type.Object({ site_id: Uuid, name: Type.String() }, { additionalProperties: false }),
  },
  "routes.draft.opened": {
    targetKind: "route",
    stages: ["done"],
    details: Type.Object(
      { site_id: Uuid, reopened: Type.Boolean() },
      { additionalProperties: false },
    ),
  },
  "routes.draft.taken_over": {
    targetKind: "route",
    stages: ["done"],
    details: Type.Object(
      {
        site_id: Uuid,
        previous_holder_id: Type.Union([Uuid, Type.Null()]),
        fencing: Type.Integer({ minimum: 1 }),
      },
      { additionalProperties: false },
    ),
  },
  "routes.draft.discarded": {
    targetKind: "route",
    stages: ["done"],
    details: Type.Object({ site_id: Uuid }, { additionalProperties: false }),
  },
  "routes.version.published": {
    targetKind: "route",
    stages: ["done"],
    details: Type.Object(
      {
        site_id: Uuid,
        number: Type.Integer({ minimum: 1 }),
        map_version_id: Uuid,
        engine_version: Type.Integer({ minimum: 1 }),
        stop_count: Type.Integer({ minimum: 0 }),
        // F-17b TP §11: counts of the version's locked legs and via-points.
        locked_legs: Type.Integer({ minimum: 0 }),
        via_points: Type.Integer({ minimum: 0 }),
      },
      { additionalProperties: false },
    ),
  },
  "routes.validity.flagged": {
    targetKind: "route",
    stages: ["done"],
    details: Type.Object(
      {
        site_id: Uuid,
        route_version_id: Uuid,
        map_version_id: Uuid,
        engine_version: Type.Integer({ minimum: 1 }),
        reason_codes: Type.Array(Type.String()),
      },
      { additionalProperties: false },
    ),
  },
} as const satisfies Record<string, ActionSpec>;

export type AuditAction = keyof typeof AUDIT_ACTIONS;

// Test-only additions (withTestActions), looked up beside the closed list.
const testActions = new Map<string, ActionSpec>();

export function actionSpec(name: string): ActionSpec | undefined {
  return (AUDIT_ACTIONS as Record<string, ActionSpec>)[name] ?? testActions.get(name);
}

export function isAuditAction(name: string): boolean {
  return actionSpec(name) !== undefined;
}

/**
 * Adds actions for the duration of `fn` (tests only). Refused outside
 * NODE_ENV=test, so production code can never widen the closed list.
 */
export async function withTestActions<T>(
  extra: Record<string, ActionSpec>,
  fn: () => Promise<T>,
): Promise<T> {
  if (process.env["NODE_ENV"] !== "test") {
    throw new Error("withTestActions is for tests only (NODE_ENV=test)");
  }
  const added = Object.keys(extra).filter((name) => !isAuditAction(name));
  for (const name of added) testActions.set(name, extra[name] as ActionSpec);
  try {
    return await fn();
  } finally {
    for (const name of added) testActions.delete(name);
  }
}
