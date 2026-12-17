"""The robot's identity from its client certificate (F-41, Technical Plan §4).

Reads the single URI SAN `urn:humanagi:tenant:<tenant>:robot:<robot>` of the
first certificate in cert.pem, with the checks of `robotIdentity` in
@humanagi/robot-identity: exactly one URI SAN, both IDs UUIDs.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from pathlib import Path

from cryptography import x509

UUID = r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
ROBOT_URI = re.compile(rf"^urn:humanagi:tenant:({UUID}):robot:({UUID})$")


class IdentityError(Exception):
    """The certificate does not carry exactly one valid robot identity."""


@dataclass(frozen=True)
class RobotIdentity:
    tenant_id: str
    robot_id: str


def identity_from_pem(pem: bytes) -> RobotIdentity:
    try:
        cert = x509.load_pem_x509_certificate(pem)
    except ValueError as err:
        raise IdentityError("not a PEM certificate") from err
    try:
        san = cert.extensions.get_extension_for_class(x509.SubjectAlternativeName)
    except x509.ExtensionNotFound as err:
        raise IdentityError("no subject alternative name") from err
    uris = san.value.get_values_for_type(x509.UniformResourceIdentifier)
    if len(uris) != 1:
        raise IdentityError(f"expected exactly one URI SAN, found {len(uris)}")
    match = ROBOT_URI.match(uris[0])
    if match is None:
        raise IdentityError("the URI SAN is not a robot identity with UUIDs")
    return RobotIdentity(tenant_id=match.group(1), robot_id=match.group(2))


def identity_from_file(path: Path) -> RobotIdentity:
    """The identity of the first certificate in a PEM file (the leaf)."""
    return identity_from_pem(path.read_bytes())
