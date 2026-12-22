"""Glasses load time: compressed API responses and a single-recipe read.

Compression covers /api/ only (Firebase Hosting already compresses the static
client). GET /api/recipes/{id} uses the same cooking authorisation as the
library listing, so glasses with a device token can read the one recipe they
cook without downloading the whole catalogue.
"""

import gzip
import json
import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from server import BASE_DIR, create_app  # noqa: E402
from test_pairing import KEY, clock, key_header, make_client, pair, store_factory  # noqa: E402,F401
from test_persistence import RECIPE  # noqa: E402

GZIP = {"Accept-Encoding": "gzip"}
IDENTITY = {"Accept-Encoding": "identity"}


@pytest.fixture
def library_client(tmp_path, monkeypatch):
    """The bundled catalogue on a disposable database."""
    for name in ("MISE_ACCESS_TOKEN", "MISE_OPEN_KITCHEN", "MEALIE_URL", "MEALIE_API_TOKEN", "OPENAI_API_KEY", "K_SERVICE"):
        monkeypatch.delenv(name, raising=False)
    app = create_app(db_path=tmp_path / "fastload.sqlite3", seed_path=BASE_DIR / "data" / "recipes.json", access_token="")
    with TestClient(app, base_url="http://127.0.0.1") as client:
        yield client


def raw_get(client, path, headers, method="GET"):
    """Response and its bytes as sent on the wire (httpx would otherwise decode)."""
    with client.stream(method, path, headers=headers) as response:
        return response, b"".join(response.iter_raw())


def test_library_is_gzipped_when_accepted_and_much_smaller(library_client):
    plain, plain_body = raw_get(library_client, "/api/recipes", IDENTITY)
    packed, packed_body = raw_get(library_client, "/api/recipes", GZIP)
    assert plain.status_code == packed.status_code == 200
    assert "content-encoding" not in plain.headers
    assert packed.headers["content-encoding"] == "gzip"
    assert "accept-encoding" in packed.headers["vary"].lower()
    assert int(packed.headers["content-length"]) == len(packed_body)
    assert gzip.decompress(packed_body) == plain_body
    assert len(packed_body) * 4 < len(plain_body)


def test_compressed_api_keeps_security_and_cache_headers(library_client):
    for path in ("/api/recipes", "/api/recipes/stirfry"):
        response, _ = raw_get(library_client, path, GZIP)
        assert response.headers["content-encoding"] == "gzip"
        assert response.headers["cache-control"] == "no-store"
        assert response.headers["x-content-type-options"] == "nosniff"
        assert response.headers["referrer-policy"] == "no-referrer"
        assert response.headers["content-type"] == "application/json"


def test_small_api_responses_are_not_compressed(library_client):
    for path in ("/api/status", "/api/session", "/api/recipes/no-such-recipe"):
        response, body = raw_get(library_client, path, GZIP)
        assert len(body) < 1000, path
        assert "content-encoding" not in response.headers, path
        assert response.headers["cache-control"] == "no-store"


def test_static_files_and_manifest_are_left_to_hosting(library_client):
    for path in ("/app.js", "/.well-known/meta-wearables-manifest.json", "/glasses"):
        response, body = raw_get(library_client, path, GZIP)
        assert response.status_code == 200 and "content-encoding" not in response.headers, path
    manifest, _ = raw_get(library_client, "/.well-known/meta-wearables-manifest.json", GZIP)
    assert manifest.headers["content-type"] == "application/json; charset=utf-8"


def test_head_requests_still_work(library_client):
    for path in ("/.well-known/meta-wearables-manifest.json", "/app.js"):
        get, get_body = raw_get(library_client, path, GZIP)
        head, head_body = raw_get(library_client, path, GZIP, method="HEAD")
        assert head.status_code == 200 and head_body == b"", path
        assert "content-encoding" not in head.headers
        assert head.headers["content-length"] == str(len(get_body))
        assert head.headers["content-type"] == get.headers["content-type"]


def test_request_size_limit_is_unchanged_with_gzip(library_client):
    body = json.dumps({"title": "x", "text": "a" * 600_000})
    response = library_client.post("/api/import-text", content=body, headers={**GZIP, "Content-Type": "application/json"})
    assert response.status_code == 413 and response.json()["detail"] == "Request is too large"
    assert "content-encoding" not in response.headers


def test_one_recipe_matches_the_library_entry(library_client):
    library = library_client.get("/api/recipes").json()["recipes"]
    wanted = next(recipe for recipe in library if recipe["id"] == "stirfry")
    response = library_client.get("/api/recipes/stirfry", headers=GZIP)
    assert response.status_code == 200 and response.json() == wanted
    missing = library_client.get("/api/recipes/no-such-recipe")
    assert missing.status_code == 404 and missing.json() == {"detail": "Recipe not found"}


def test_recipe_ids_with_slashes_are_reachable(tmp_path, monkeypatch):
    monkeypatch.delenv("MISE_ACCESS_TOKEN", raising=False)
    monkeypatch.delenv("MISE_OPEN_KITCHEN", raising=False)
    seed = tmp_path / "seed.json"
    seed.write_text(json.dumps([dict(RECIPE, id="books/pasta")]))
    with TestClient(create_app(db_path=tmp_path / "db.sqlite3", seed_path=seed, access_token=""), base_url="http://127.0.0.1") as client:
        assert client.get("/api/recipes/books%2Fpasta").json()["id"] == "books/pasta"
        assert client.get("/api/recipes/books/pasta").json()["id"] == "books/pasta"


def test_one_recipe_uses_cooking_authorisation(make_client):
    client = make_client()
    path = f"/api/recipes/{RECIPE['id']}"
    assert client.get(path).status_code == 401
    assert client.get(path, headers=key_header("wrong")).status_code == 401
    assert client.get("/api/recipes/no-such-recipe").status_code == 401  # never reveals which IDs exist
    assert client.get(path, headers=key_header()).json()["id"] == RECIPE["id"]
    device = key_header(pair(client))
    assert client.get(path, headers=device).json()["id"] == RECIPE["id"]
    assert client.get("/api/recipes/no-such-recipe", headers=device).status_code == 404
    # A device token still cannot edit the recipe at the same address.
    refused = client.put(path, json=RECIPE, headers=device)
    assert refused.status_code == 403 and refused.json()["detail"] == "This needs the kitchen key."
    assert client.delete("/api/devices", headers=key_header()).status_code == 200
    assert client.get(path, headers=device).status_code == 401


def test_open_kitchen_reads_one_recipe_without_a_key(make_client):
    client = make_client(open_cooking=True)
    assert client.get(f"/api/recipes/{RECIPE['id']}").json()["id"] == RECIPE["id"]
    assert client.get("/api/recipes/no-such-recipe").status_code == 404
