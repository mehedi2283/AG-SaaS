"""Envelope encryption: AES-256-GCM, per-tenant DEK wrapped by the KEK. Decrypt only here, only in memory."""

import base64
import os
import uuid

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from app.core.errors import AppError

NONCE_LEN = 12
_DEK_AAD = b"gazi-dek-v1"


class CryptoError(AppError):
    error_code, title = "crypto_failed", "Decryption failed"


def load_kek(b64: str) -> bytes:
    kek = base64.b64decode(b64)
    if len(kek) != 32:
        raise ValueError("KEK must be 32 bytes")
    return kek


def new_wrapped_dek(kek: bytes) -> bytes:
    """A fresh tenant DEK, wrapped: nonce(12) || ciphertext(32) || tag(16) = 60 bytes."""
    nonce = os.urandom(NONCE_LEN)
    return nonce + AESGCM(kek).encrypt(nonce, AESGCM.generate_key(bit_length=256), _DEK_AAD)


def unwrap_dek(kek: bytes, wrapped: bytes) -> bytes:
    try:
        return AESGCM(kek).decrypt(wrapped[:NONCE_LEN], wrapped[NONCE_LEN:], _DEK_AAD)
    except InvalidTag as exc:
        raise CryptoError("Could not unwrap tenant key") from exc


def encrypt(dek: bytes, tenant_id: uuid.UUID, plaintext: str) -> tuple[bytes, bytes]:
    """Returns (ciphertext, nonce). The tenant id is bound as AAD, so a row copied to another tenant fails."""
    nonce = os.urandom(NONCE_LEN)
    return AESGCM(dek).encrypt(nonce, plaintext.encode(), tenant_id.bytes), nonce


def decrypt(dek: bytes, tenant_id: uuid.UUID, ciphertext: bytes, nonce: bytes) -> str:
    try:
        return AESGCM(dek).decrypt(nonce, ciphertext, tenant_id.bytes).decode()
    except InvalidTag as exc:
        raise CryptoError("Could not decrypt secret") from exc


def last4(secret: str) -> str:
    return secret[-4:] if len(secret) >= 8 else ""


def mask(key_last4: str | None) -> str:
    return f"••••{key_last4 or ''}"
