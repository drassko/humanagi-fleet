"""The loopback server: the shim as the pilot's gateway (F-41, Technical Plan §3).

Serves navigation.v1.NavigationService (CommandChannel and UpdateStatus) on
127.0.0.1 over TLS, for today's agent. The translation layer.
"""

from __future__ import annotations

import datetime
import hashlib
import hmac
import ipaddress
import threading
from concurrent import futures
from pathlib import Path
from typing import Iterator

import grpc
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID

from ._gen import navigation_service_pb2 as nav
from ._gen import navigation_service_pb2_grpc as nav_grpc
from .core import Core
from .logs import EventLog
from .store import Store

CA_FILE = "loopback-ca.pem"
SERVER_CERT_FILE = "loopback-server.pem"
SERVER_KEY_FILE = "loopback-server.key"
PIN_KEY = "pin"
TICK_S = 2.0
VALIDITY = datetime.timedelta(days=3650)


def make_loopback_certs(directory: Path) -> None:
    """A P-256 loopback CA and a server certificate for localhost and 127.0.0.1.

    The CA's private key is never written: only loopback-ca.pem, the server
    certificate and its key (mode 600) are kept.
    """
    directory.mkdir(parents=True, exist_ok=True)
    now = datetime.datetime.now(datetime.timezone.utc)
    ca_key = ec.generate_private_key(ec.SECP256R1())
    ca_name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "humanagi-shim loopback CA")])
    ca = (
        x509.CertificateBuilder()
        .subject_name(ca_name)
        .issuer_name(ca_name)
        .public_key(ca_key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - datetime.timedelta(hours=1))
        .not_valid_after(now + VALIDITY)
        .add_extension(x509.BasicConstraints(ca=True, path_length=0), critical=True)
        .add_extension(
            x509.KeyUsage(
                digital_signature=False,
                content_commitment=False,
                key_encipherment=False,
                data_encipherment=False,
                key_agreement=False,
                key_cert_sign=True,
                crl_sign=True,
                encipher_only=False,
                decipher_only=False,
            ),
            critical=True,
        )
        .sign(ca_key, hashes.SHA256())
    )
    server_key = ec.generate_private_key(ec.SECP256R1())
    server = (
        x509.CertificateBuilder()
        .subject_name(x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "localhost")]))
        .issuer_name(ca_name)
        .public_key(server_key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - datetime.timedelta(hours=1))
        .not_valid_after(now + VALIDITY)
        .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
        .add_extension(x509.ExtendedKeyUsage([ExtendedKeyUsageOID.SERVER_AUTH]), critical=False)
        .add_extension(
            x509.SubjectAlternativeName(
                [x509.DNSName("localhost"), x509.IPAddress(ipaddress.ip_address("127.0.0.1"))]
            ),
            critical=False,
        )
        .sign(ca_key, hashes.SHA256())
    )
    (directory / CA_FILE).write_bytes(ca.public_bytes(serialization.Encoding.PEM))
    (directory / SERVER_CERT_FILE).write_bytes(server.public_bytes(serialization.Encoding.PEM))
    key_path = directory / SERVER_KEY_FILE
    key_path.write_bytes(
        server_key.private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.PKCS8,
            serialization.NoEncryption(),
        )
    )
    key_path.chmod(0o600)


def _secret_of(context: grpc.ServicerContext) -> str | None:
    for key, value in context.invocation_metadata():
        if key == "x-robot-secret":
            return str(value)
    return None


class Gateway(nav_grpc.NavigationServiceServicer):
    """CommandChannel and UpdateStatus, as the pilot's gateway served them."""

    def __init__(self, core: Core, store: Store, log: EventLog) -> None:
        self._core = core
        self._store = store
        self._log = log
        self._pin_lock = threading.Lock()
        self._stream_lock = threading.Lock()
        self._stream_id = 0

    # --- the pinned secret ----------------------------------------------------

    def _authorised(self, context: grpc.ServicerContext) -> bool:
        secret = _secret_of(context)
        if not secret:
            return False
        digest = hashlib.sha256(secret.encode("utf-8")).digest()
        with self._pin_lock:
            pinned = self._store.get_meta(PIN_KEY)
            if pinned is None:
                self._store.set_meta(PIN_KEY, digest)
                self._log.event("shim.pin_set")
                return True
            if hmac.compare_digest(pinned, digest):
                return True
        self._log.event("shim.pin_mismatch")
        return False

    # --- UpdateStatus -----------------------------------------------------------

    def UpdateStatus(
        self, request: nav.NavigationStatus, context: grpc.ServicerContext
    ) -> nav.StatusResponse:
        if not self._authorised(context):
            context.abort(grpc.StatusCode.UNAUTHENTICATED, "robot secret does not match")
        self._core.on_status(request)
        return nav.StatusResponse(success=True)

    # --- CommandChannel ---------------------------------------------------------

    def CommandChannel(
        self, request_iterator: Iterator[nav.RobotMessage], context: grpc.ServicerContext
    ) -> Iterator[nav.PlatformCommand]:
        if not self._authorised(context):
            context.abort(grpc.StatusCode.UNAUTHENTICATED, "robot secret does not match")
        try:
            first = next(request_iterator)
        except (StopIteration, grpc.RpcError):
            return
        # The agent waits for the headers before it goes on (command_channel.py).
        context.send_initial_metadata(())
        version = first.hello.agent_version if first.HasField("hello") else ""
        with self._stream_lock:
            replaced = self._core.agent_connected
            self._stream_id += 1
            mine = self._stream_id
            if replaced:
                # A new channel replaces a live one: the old one is handled as a
                # drop, so its pending commands are answered and the slot is freed.
                self._core.on_agent(False)
                self._log.event("agent.disconnected", agent_version=self._core.agent_version)
            self._core.on_agent(True, version)
        self._log.event("agent.connected", agent_version=version)
        done = threading.Event()

        def read() -> None:
            try:
                for message in request_iterator:
                    body = message.WhichOneof("body")
                    if body == "command_result":
                        self._core.on_command_result(message.command_result)
                    elif body in ("sync_file", "sync_done"):
                        self._log.event("agent.sync_ignored", kind=body)
            except grpc.RpcError:
                pass
            finally:
                done.set()
                self._core.wake()

        threading.Thread(target=read, daemon=True, name="agent-reader").start()
        try:
            while context.is_active() and not done.is_set() and mine == self._stream_id:
                commands = self._core.take_for_agent(TICK_S)
                if done.is_set() or mine != self._stream_id:
                    break
                if not commands:
                    yield self._core.tick()
                yield from commands
        finally:
            with self._stream_lock:
                last = mine == self._stream_id
                if last:
                    self._core.on_agent(False)
            if last:
                self._log.event("agent.disconnected", agent_version=self._core.agent_version)


def serve(core: Core, store: Store, log: EventLog, cert_dir: Path, address: str) -> grpc.Server:
    server = grpc.server(futures.ThreadPoolExecutor(max_workers=8))
    nav_grpc.add_NavigationServiceServicer_to_server(Gateway(core, store, log), server)
    creds = grpc.ssl_server_credentials(
        [((cert_dir / SERVER_KEY_FILE).read_bytes(), (cert_dir / SERVER_CERT_FILE).read_bytes())]
    )
    server.add_secure_port(address, creds)
    server.start()
    return server
