"""Platform signing keys and offer signatures (F-18a, R12; ADR-0027).

Keys reach the robot only in its enrollment answer (F-33's client and F-42's
installer store them; `python -m humanagi_shim seed-key` stores one for
development). An offer is verified over its manifest bytes exactly as
received, never over a re-encoding, with the key its `key_id` names.
"""

from __future__ import annotations

import hashlib

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

KEY_BYTES = 32


def key_id_of(public_key: bytes) -> str:
    """DeliveryOffer.key_id: the first 16 hex characters of SHA-256(raw public key)."""
    return hashlib.sha256(public_key).hexdigest()[:16]


def verify(keys: dict[str, bytes], key_id: str, manifest: bytes, signature: bytes) -> str | None:
    """None when the signature verifies; otherwise the reject reason's name."""
    public = keys.get(key_id)
    if public is None:
        return "UNKNOWN_KEY"
    try:
        Ed25519PublicKey.from_public_bytes(public).verify(signature, manifest)
    except (InvalidSignature, ValueError):
        return "BAD_SIGNATURE"
    return None
