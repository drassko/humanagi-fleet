# Synthetic test data (CLAUDE.md §5.2): throwaway CAs and certificates made per test.
"""The shim's link refuses a robot-link it cannot verify (F-41, Technical Plan §4).

The shim's own channel (`Link._channel`: the robot CA root and the server-name
check) is pointed at FakeLink serving each certificate in turn. The
certificates are made here, not taken from robot-sim's `.certs/negatives`:
those negatives are client certificates without the `robot-link` name, so they
would fail the name check and prove nothing about the CA or the expiry check.
Every bad server certificate below differs from the good one in one way only.
"""

from __future__ import annotations

import datetime
from dataclasses import dataclass
from pathlib import Path
from typing import Any, cast

import grpc
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID

from humanagi_shim.link import Link

from ..harness import fake_link
from .conftest import free_port

SERVER_NAME = "robot-link"
NOW = datetime.datetime.now(datetime.timezone.utc)


@dataclass
class Ca:
    key: ec.EllipticCurvePrivateKey
    cert: x509.Certificate


def make_ca(name: str) -> Ca:
    key = ec.generate_private_key(ec.SECP256R1())
    subject = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, name)])
    cert = (
        x509.CertificateBuilder()
        .subject_name(subject)
        .issuer_name(subject)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(NOW - datetime.timedelta(days=1))
        .not_valid_after(NOW + datetime.timedelta(days=1))
        .add_extension(x509.BasicConstraints(ca=True, path_length=None), critical=True)
        .add_extension(
            x509.KeyUsage(False, False, False, False, False, True, True, False, False),
            critical=True,
        )
        .sign(key, hashes.SHA256())
    )
    return Ca(key, cert)


def issue(
    ca: Ca,
    directory: Path,
    *,
    dns: str | None = None,
    uri: str | None = None,
    expired: bool = False,
) -> Path:
    key = ec.generate_private_key(ec.SECP256R1())
    after = NOW - datetime.timedelta(days=1) if expired else NOW + datetime.timedelta(days=1)
    names: list[x509.GeneralName] = []
    if dns:
        names.append(x509.DNSName(dns))
    if uri:
        names.append(x509.UniformResourceIdentifier(uri))
    usage = ExtendedKeyUsageOID.SERVER_AUTH if dns else ExtendedKeyUsageOID.CLIENT_AUTH
    cert = (
        x509.CertificateBuilder()
        .subject_name(x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, dns or "robot")]))
        .issuer_name(ca.cert.subject)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(NOW - datetime.timedelta(days=2))
        .not_valid_after(after)
        .add_extension(x509.SubjectAlternativeName(names), critical=False)
        .add_extension(x509.ExtendedKeyUsage([usage]), critical=False)
        .sign(ca.key, hashes.SHA256())
    )
    directory.mkdir(parents=True)
    (directory / "cert.pem").write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    (directory / "key.pem").write_bytes(
        key.private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.PKCS8,
            serialization.NoEncryption(),
        )
    )
    (directory / "root.pem").write_bytes(ca.cert.public_bytes(serialization.Encoding.PEM))
    return directory


def connects(robot_dir: Path, server_dir: Path, server_name: str = SERVER_NAME) -> bool:
    port = free_port()
    # FakeLink trusts the robot's CA for client certificates (root.pem of `certs`).
    server, _ = fake_link.serve(robot_dir, port, server_dir)
    link = Link(
        core=cast(Any, None),  # _channel uses no core, identity or log
        identity=cast(Any, None),
        address=f"127.0.0.1:{port}",
        server_name=server_name,
        cert_dir=robot_dir,
        model_code="A2-W",
        shim_version="test",
        agent_version=lambda: "",
        log=cast(Any, None),
        mono=lambda: 0.0,
    )
    channel = link._channel()
    try:
        grpc.channel_ready_future(channel).result(timeout=3)
        return True
    except grpc.FutureTimeoutError:
        return False
    finally:
        channel.close()
        server.stop(0)


def robot(tmp_path: Path, ca: Ca) -> Path:
    return issue(
        ca,
        tmp_path / "robot",
        uri="urn:humanagi:tenant:00000000-0000-4000-8000-0000000000a1"
        ":robot:00000000-0000-4000-8000-0000000000b1",
    )


def test_link_tls_accepts_a_server_from_the_robot_ca(tmp_path: Path) -> None:
    ca = make_ca("robot CA")
    good = issue(ca, tmp_path / "good", dns=SERVER_NAME)
    assert connects(robot(tmp_path, ca), good)


def test_link_tls_refuses_a_server_from_another_ca(tmp_path: Path) -> None:
    ca, other = make_ca("robot CA"), make_ca("another CA")
    wrong_ca = issue(other, tmp_path / "wrong-ca", dns=SERVER_NAME)
    assert not connects(robot(tmp_path, ca), wrong_ca)


def test_link_tls_refuses_an_expired_server(tmp_path: Path) -> None:
    ca = make_ca("robot CA")
    expired = issue(ca, tmp_path / "expired", dns=SERVER_NAME, expired=True)
    assert not connects(robot(tmp_path, ca), expired)


def test_link_tls_refuses_a_server_name_that_does_not_match(tmp_path: Path) -> None:
    ca = make_ca("robot CA")
    good = issue(ca, tmp_path / "good", dns=SERVER_NAME)
    assert not connects(robot(tmp_path, ca), good, "not-robot-link.invalid")
