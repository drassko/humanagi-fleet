"""Checks that the storage client refuses TLS 1.2 (F-20a §12, check-isolation.sh).

`python -m humanagi_worker.tlsprobe <host> <port>` connects with the storage
module's TLS context. Exit 0: refused for its protocol version; 1: the
handshake succeeded; 2: any other error, which the isolation check counts as
a broken probe, never as a pass.
"""

from __future__ import annotations

import os
import socket
import ssl
import sys
from pathlib import Path

from humanagi_worker.storage import tls_context

PROTOCOL_REASONS = frozenset({"UNSUPPORTED_PROTOCOL", "TLSV1_ALERT_PROTOCOL_VERSION"})


def probe(host: str, port: int, ca_file: Path) -> int:
    try:
        context = tls_context(ca_file)
        with (
            socket.create_connection((host, port), timeout=5) as raw,
            context.wrap_socket(raw, server_hostname=host),
        ):
            return 1
    except ssl.SSLError as err:
        return 0 if err.reason in PROTOCOL_REASONS else 2
    except OSError:
        return 2


def main(argv: list[str]) -> int:
    if len(argv) != 2:
        print("usage: python -m humanagi_worker.tlsprobe <host> <port>", file=sys.stderr)
        return 2
    tls_dir = Path(os.environ.get("TLS_DIR", "") or "/etc/humanagi/tls")
    code = probe(argv[0], int(argv[1]), tls_dir / "ca.pem")
    print({0: "refused TLS 1.2", 1: "accepted the handshake", 2: "probe broken"}[code])
    return code


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
