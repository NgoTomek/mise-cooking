"""Build Meta's install deep link and a genuine QR without contacting a service."""

from __future__ import annotations

import ipaddress
import re
from urllib.parse import quote, urlsplit

import qrcode
from qrcode.image.svg import SvgPathFillImage

APP_NAME = "Mise"
_LOCAL_SUFFIXES = ("localhost", "local", "localdomain", "internal", "intranet", "lan", "home", "test", "invalid", "example", "onion")
_LABEL = re.compile(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\Z")
_NUMERIC_LABEL = re.compile(r"(?:[0-9]+|0x[0-9a-f]+)\Z", re.IGNORECASE)


def public_origin(value: str) -> str:
    """Accept an explicit HTTPS origin, never infer it from a request Host header.

    This is syntactic validation only. We do not resolve DNS or claim that a
    configured deployment is reachable, TLS-valid, or installed on a device.
    """
    error = "MISE_PUBLIC_ORIGIN must be a public HTTPS origin without a path, credentials, query or fragment."
    if not value or any(character.isspace() or ord(character) < 32 for character in value) or "\\" in value:
        raise ValueError(error)
    try:
        parsed = urlsplit(value)
        hostname = parsed.hostname
        port = parsed.port
        if (parsed.scheme != "https" or not hostname or parsed.username is not None
                or parsed.password is not None or parsed.path or "?" in value or "#" in value
                or (port is not None and not 1 <= port <= 65535)):
            raise ValueError(error)
        if hostname.endswith(".") or "%" in hostname:
            raise ValueError(error)
        try:
            address = ipaddress.ip_address(hostname)
        except ValueError:
            # IDNA provides a canonical ASCII origin while rejecting malformed
            # host labels. Browser-specific numeric-IP spellings are not domains.
            hostname = hostname.encode("idna").decode("ascii").lower()
            labels = hostname.split(".")
            if (len(labels) < 2 or len(hostname) > 253 or not all(_LABEL.fullmatch(label) for label in labels)
                    or _NUMERIC_LABEL.fullmatch(labels[-1])
                    or any(hostname == suffix or hostname.endswith("." + suffix) for suffix in _LOCAL_SUFFIXES)
                    or hostname == "home.arpa" or hostname.endswith(".home.arpa")):
                raise ValueError(error)
        else:
            if not address.is_global or address.is_multicast or address.is_reserved:
                raise ValueError(error)
            hostname = f"[{address.compressed}]" if address.version == 6 else str(address)
    except (ValueError, UnicodeError) as exc:
        raise ValueError(error) from exc
    return "https://" + hostname + (f":{port}" if port not in (None, 443) else "")


def connection_payload(origin: str, recipe_id: str | None = None) -> dict:
    """An install invitation, not a claim that glasses have connected."""
    launch_url = public_origin(origin) + "/glasses"
    if recipe_id is not None:
        launch_url += "?recipe=" + quote(recipe_id, safe="")
    # Official Meta publish helper format. Keep credentials and preview flags out.
    # https://github.com/facebook/meta-wearables-webapp/blob/e9f22110c3f9fecec6b3f0f7fda850c56f8954dc/plugins/meta-wearables-webapp/skills/ai-glasses-webapp-publish/scripts/publish-to-vercel.mjs
    install_url = "fb-viewapp://web_app_deep_link?appName=" + quote(APP_NAME, safe="") + "&appUrl=" + quote(launch_url, safe="")
    qr = qrcode.QRCode(error_correction=qrcode.constants.ERROR_CORRECT_M, box_size=8, border=4)
    qr.add_data(install_url)
    try:
        qr.make(fit=True)
    except (qrcode.exceptions.DataOverflowError, ValueError) as exc:
        raise ValueError("Recipe link is too long to fit a glasses install QR.") from exc
    image = qr.make_image(image_factory=SvgPathFillImage)
    return {"available": True, "appName": APP_NAME, "launchUrl": launch_url,
            "installUrl": install_url, "qrSvg": image.to_string(encoding="unicode")}
