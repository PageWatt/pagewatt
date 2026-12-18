"""Ed25519 signing for buyer orders (RFC 8032).

Uses the `cryptography` package when it is installed (fast, constant-time). Otherwise falls back to the
pure-Python reference algorithm of RFC 8032 section 6: correct and dependency-free, but slower and not
constant-time, which is acceptable for signing a few orders on your own machine. Install
`pagewatt[fast]` to always use `cryptography`.
"""
from __future__ import annotations

import base64
import hashlib
import os

try:  # pragma: no cover - depends on the environment
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey as _CryptoKey
    from cryptography.hazmat.primitives import serialization as _ser
except Exception:  # pragma: no cover
    _CryptoKey = None


def b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def from_b64url(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


# ---- RFC 8032 reference implementation (section 6) ----
_p = 2**255 - 19
_q = 2**252 + 27742317777372353535851937790883648493
_d = -121665 * pow(121666, _p - 2, _p) % _p
_I = pow(2, (_p - 1) // 4, _p)


def _sha512(m: bytes) -> bytes:
    return hashlib.sha512(m).digest()


def _add(P, Q):
    A, B = (P[1] - P[0]) * (Q[1] - Q[0]) % _p, (P[1] + P[0]) * (Q[1] + Q[0]) % _p
    C, D = 2 * P[3] * Q[3] * _d % _p, 2 * P[2] * Q[2] % _p
    E, F, G, H = B - A, D - C, D + C, B + A
    return (E * F % _p, G * H % _p, F * G % _p, E * H % _p)


def _mul(s: int, P):
    Q = (0, 1, 1, 0)
    while s > 0:
        if s & 1:
            Q = _add(Q, P)
        P = _add(P, P)
        s >>= 1
    return Q


def _recover_x(y: int, sign: int):
    if y >= _p:
        return None
    x2 = (y * y - 1) * pow(_d * y * y + 1, _p - 2, _p)
    if x2 == 0:
        return None if sign else 0
    x = pow(x2, (_p + 3) // 8, _p)
    if (x * x - x2) % _p != 0:
        x = x * _I % _p
    if (x * x - x2) % _p != 0:
        return None
    if (x & 1) != sign:
        x = _p - x
    return x


_gy = 4 * pow(5, _p - 2, _p) % _p
_gx = _recover_x(_gy, 0)
_G = (_gx, _gy, 1, _gx * _gy % _p)


def _compress(P) -> bytes:
    zinv = pow(P[2], _p - 2, _p)
    x, y = P[0] * zinv % _p, P[1] * zinv % _p
    return int.to_bytes(y | ((x & 1) << 255), 32, "little")


def _expand(secret: bytes):
    h = _sha512(secret)
    a = int.from_bytes(h[:32], "little")
    a &= (1 << 254) - 8
    a |= 1 << 254
    return a, h[32:]


def _public(secret: bytes) -> bytes:
    a, _ = _expand(secret)
    return _compress(_mul(a, _G))


def _sign(secret: bytes, msg: bytes) -> bytes:
    a, prefix = _expand(secret)
    A = _compress(_mul(a, _G))
    r = int.from_bytes(_sha512(prefix + msg), "little") % _q
    R = _compress(_mul(r, _G))
    h = int.from_bytes(_sha512(R + A + msg), "little") % _q
    s = (r + h * a) % _q
    return R + int.to_bytes(s, 32, "little")


# ---- Public helpers ----

def new_secret() -> bytes:
    return os.urandom(32)


def public_key(secret: bytes) -> bytes:
    if _CryptoKey is not None:
        k = _CryptoKey.from_private_bytes(secret)
        return k.public_key().public_bytes(_ser.Encoding.Raw, _ser.PublicFormat.Raw)
    return _public(secret)


def sign(secret: bytes, message: bytes) -> bytes:
    if _CryptoKey is not None:
        return _CryptoKey.from_private_bytes(secret).sign(message)
    return _sign(secret, message)
