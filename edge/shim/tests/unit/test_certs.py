# Synthetic test data (CLAUDE.md §5.2): certificates made in the test.
"""The robot identity from its certificate, and the loopback certificates (F-41, §3–§4)."""

from __future__ import annotations

import datetime
import stat
from pathlib import Path

import pytest
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID

from humanagi_shim.identity import IdentityError, identity_from_file, identity_from_pem
from humanagi_shim.loopback import CA_FILE, SERVER_CERT_FILE, SERVER_KEY_FILE, make_loopback_certs

from .conftest import ROBOT, TENANT


def cert_with_uris(*uris: str) -> bytes:
    key = ec.generate_private_key(ec.SECP256R1())
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "robot")])
    now = datetime.datetime.now(datetime.timezone.utc)
    builder = (
        x509.CertificateBuilder()
        .subject_name(name)
        .issuer_name(name)
        .public_key(key.public_key())
        .serial_number(1)
        .not_valid_before(now)
        .not_valid_after(now + datetime.timedelta(days=1))
    )
    if uris:
        builder = builder.add_extension(
            x509.SubjectAlternativeName([x509.UniformResourceIdentifier(u) for u in uris]),
            critical=False,
        )
    return builder.sign(key, hashes.SHA256()).public_bytes(serialization.Encoding.PEM)


def test_one_robot_uri_san_gives_the_identity() -> None:
    pem = cert_with_uris(f"urn:humanagi:tenant:{TENANT}:robot:{ROBOT}")
    got = identity_from_pem(pem)
    assert (got.tenant_id, got.robot_id) == (TENANT, ROBOT)


@pytest.mark.parametrize(
    "uris",
    [
        (),
        (
            f"urn:humanagi:tenant:{TENANT}:robot:{ROBOT}",
            f"urn:humanagi:tenant:{TENANT}:robot:{ROBOT}",
        ),
        (f"urn:humanagi:tenant:{TENANT}:robot:Q-07",),
    ],
    ids=["no-uri-san", "two-uri-sans", "not-a-uuid"],
)
def test_anything_else_is_refused(uris: tuple[str, ...]) -> None:
    with pytest.raises(IdentityError):
        identity_from_pem(cert_with_uris(*uris))


def test_the_leaf_is_the_first_certificate_in_the_file(tmp_path: Path) -> None:
    leaf = cert_with_uris(f"urn:humanagi:tenant:{TENANT}:robot:{ROBOT}")
    (tmp_path / "cert.pem").write_bytes(leaf + cert_with_uris())
    assert identity_from_file(tmp_path / "cert.pem").robot_id == ROBOT


def test_loopback_certs_keep_no_ca_key(tmp_path: Path) -> None:
    make_loopback_certs(tmp_path)
    assert sorted(p.name for p in tmp_path.iterdir()) == sorted(
        [CA_FILE, SERVER_CERT_FILE, SERVER_KEY_FILE]
    )
    assert stat.S_IMODE((tmp_path / SERVER_KEY_FILE).stat().st_mode) == 0o600
    ca = x509.load_pem_x509_certificate((tmp_path / CA_FILE).read_bytes())
    server = x509.load_pem_x509_certificate((tmp_path / SERVER_CERT_FILE).read_bytes())
    assert ca.extensions.get_extension_for_class(x509.BasicConstraints).value.ca
    san = server.extensions.get_extension_for_class(x509.SubjectAlternativeName).value
    assert san.get_values_for_type(x509.DNSName) == ["localhost"]
    assert [str(ip) for ip in san.get_values_for_type(x509.IPAddress)] == ["127.0.0.1"]
    eku = server.extensions.get_extension_for_class(x509.ExtendedKeyUsage).value
    assert ExtendedKeyUsageOID.SERVER_AUTH in eku
    assert server.issuer == ca.subject
