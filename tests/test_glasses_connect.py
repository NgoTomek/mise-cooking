"""Read-only glasses installation invitations and origin/security boundaries."""

import json
import re
import socket
import sys
from pathlib import Path
from urllib.parse import parse_qs, urlsplit
from xml.etree import ElementTree

import pytest
import qrcode
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import glasses_connect
from server import create_app


@pytest.fixture
def setup(tmp_path, monkeypatch):
    monkeypatch.delenv("MISE_PUBLIC_ORIGIN", raising=False)
    video = {"url": "https://cdn.example.com/clip.mp4", "sourceUrl": "https://example.com/recipe"}
    recipes = [
        {"id": "video-recipe", "title": "Video recipe", "steps": [{"text": "Cook.", "video": video}, {"text": "Serve."}]},
        {"id": "text-recipe", "title": "Text recipe", "steps": [{"text": "Cook."}]},
        {"id": "special & / ? ☕", "title": "Special characters", "steps": [{"text": "Cook.", "video": video}]},
    ]
    seed = tmp_path / "recipes.json"
    seed.write_text(json.dumps(recipes))
    return {"db_path": tmp_path / "session.sqlite3", "seed_path": seed, "access_token": ""}


def test_unconfigured_is_honest_and_never_uses_request_host(setup):
    with TestClient(create_app(**dict(setup, access_token="kitchen-secret")), base_url="https://untrusted.example.net") as client:
        response = client.get("/api/glasses-connection", headers={"Authorization": "Bearer kitchen-secret"})
        assert response.status_code == 200
        assert response.json() == {"available": False, "reason": "not_configured"}
        assert response.headers["Cache-Control"] == "no-store"


def test_configured_invitation_is_authenticated_read_only_and_has_no_secret(setup, monkeypatch):
    monkeypatch.setenv("MISE_PUBLIC_ORIGIN", "https://mise.example.com")
    def no_network(*args, **kwargs):
        raise AssertionError("Creating an install invitation must not resolve DNS or fetch a URL")
    monkeypatch.setattr(socket, "getaddrinfo", no_network)
    with TestClient(create_app(**dict(setup, access_token="kitchen-secret")), base_url="https://spoofed.example.net") as client:
        assert client.get("/api/glasses-connection").status_code == 401
        assert client.get("/api/glasses-connection", headers={"Authorization": "Bearer wrong"}).status_code == 401
        headers = {"Authorization": "Bearer kitchen-secret"}
        before = client.get("/api/session", headers=headers).json()
        response = client.get("/api/glasses-connection?recipeId=video-recipe", headers=headers)
        assert response.status_code == 200
        payload = response.json()
        assert payload["available"] is True and payload["appName"] == "Mise"
        assert payload["launchUrl"] == "https://mise.example.com/glasses?recipe=video-recipe"
        assert payload["installUrl"] == "fb-viewapp://web_app_deep_link?appName=Mise&appUrl=https%3A%2F%2Fmise.example.com%2Fglasses%3Frecipe%3Dvideo-recipe"
        assert set(payload) == {"available", "appName", "launchUrl", "installUrl", "qrSvg"}
        assert not any(word in response.text for word in ("kitchen-secret", "spoofed.example.net", "preview=", "demo="))
        assert client.get("/api/session", headers=headers).json() == before


def test_special_recipe_id_roundtrips_without_query_injection(setup):
    with TestClient(create_app(**setup, public_origin="https://mise.example.com"), base_url="http://127.0.0.1") as client:
        recipe_id = "special & / ? ☕"
        response = client.get("/api/glasses-connection", params={"recipeId": recipe_id})
        assert response.status_code == 200
        payload = response.json()
        install = urlsplit(payload["installUrl"])
        assert (install.scheme, install.netloc) == ("fb-viewapp", "web_app_deep_link")
        assert parse_qs(install.query) == {"appName": ["Mise"], "appUrl": [payload["launchUrl"]]}
        launch = urlsplit(payload["launchUrl"])
        assert (launch.netloc, launch.path, launch.fragment) == ("mise.example.com", "/glasses", "")
        assert parse_qs(launch.query) == {"recipe": [recipe_id]}


@pytest.mark.parametrize("origin", [
    "http://mise.example.com", "https://localhost", "https://localhost:8765", "https://a.localhost",
    "https://127.0.0.1", "https://127.1", "https://2130706433", "https://0177.0.0.1", "https://0x7f000001",
    "https://[::1]", "https://[fe80::1]", "https://[fd00::1]", "https://[::ffff:127.0.0.1]",
    "https://10.0.0.1", "https://172.16.2.1", "https://192.168.1.1", "https://169.254.169.254",
    "https://224.0.0.1", "https://100.64.0.1", "https://0.0.0.0", "https://[2001:db8::1]",
    "https://kitchen.local", "https://kitchen.lan", "https://kitchen.internal", "https://mise.home.arpa",
    "https://mise.test", "https://mise.invalid", "https://server", "https://mise.example.com.",
    "https://mise.example.com/", "https://mise.example.com/glasses", "https://mise.example.com?key=secret",
    "https://mise.example.com?", "https://mise.example.com#", "https://mise.example.com#hello",
    "https://secret@mise.example.com", "https://a:b@mise.example.com", "https://mise.example.com:0",
    "https://mise.example.com:99999", "https://mise.example.com\\@localhost", " https://mise.example.com",
    "https://mise.example.com\n", "https://%31%32%37.0.0.1", "https://bad_name.example.com", "//mise.example.com",
])
def test_nonpublic_or_ambiguous_origin_rejected(origin):
    with pytest.raises(ValueError, match="MISE_PUBLIC_ORIGIN"):
        glasses_connect.public_origin(origin)


@pytest.mark.parametrize(("value", "expected"), [
    ("https://mise.example.com", "https://mise.example.com"),
    ("https://MISE.EXAMPLE.COM:443", "https://mise.example.com"),
    ("https://mise.example.com:8443", "https://mise.example.com:8443"),
    ("https://8.8.8.8", "https://8.8.8.8"),
    ("https://[2606:4700:4700::1111]", "https://[2606:4700:4700::1111]"),
])
def test_public_origin_is_canonical(value, expected):
    assert glasses_connect.public_origin(value) == expected


def test_invalid_config_and_unknown_recipes_have_clear_status(setup):
    with TestClient(create_app(**setup, public_origin="https://secret@localhost"), base_url="http://127.0.0.1") as client:
        response = client.get("/api/glasses-connection")
        assert response.status_code == 422
        assert "MISE_PUBLIC_ORIGIN" in response.json()["detail"]
        assert "secret" not in response.text
    with TestClient(create_app(**setup), base_url="http://127.0.0.1") as client:
        assert client.get("/api/glasses-connection?recipeId=missing").status_code == 404
        assert client.get("/api/glasses-connection?recipeId=").status_code == 422
        assert client.get("/api/glasses-connection", params={"recipeId": "x" * 201}).status_code == 422
        for recipe_id in ("video-recipe", "text-recipe"):  # a step video is optional
            assert client.get(f"/api/glasses-connection?recipeId={recipe_id}").json() == {"available": False, "reason": "not_configured"}


def test_svg_is_actual_qr_modules_for_exact_install_url():
    payload = glasses_connect.connection_payload("https://mise.example.com", "video-recipe")
    svg = ElementTree.fromstring(payload["qrSvg"])
    assert svg.tag == "{http://www.w3.org/2000/svg}svg"
    children = list(svg)
    assert [child.tag.rsplit("}", 1)[-1] for child in children] == ["rect", "path"]
    assert children[0].get("fill") == "white"
    # Round-trip the emitted path into its module matrix, including quiet zone.
    # This tests the SVG rendered by the client, not a mocked placeholder image.
    qr = qrcode.QRCode(error_correction=qrcode.constants.ERROR_CORRECT_M, box_size=8, border=4)
    qr.add_data(payload["installUrl"])
    qr.make(fit=True)
    matrix = qr.get_matrix()
    size = len(matrix)
    emitted = [[False] * size for _ in range(size)]
    for x, y in re.findall(r"M([\d.]+),([\d.]+)H", children[1].get("d")):
        emitted[round(float(y) / 0.8)][round(float(x) / 0.8)] = True
    assert emitted == matrix
    assert len(re.findall("M", children[1].get("d"))) > 200


def test_oversize_encoded_recipe_link_fails_clearly():
    with pytest.raises(ValueError, match="too long"):
        glasses_connect.connection_payload("https://mise.example.com", "🍳" * 200)
