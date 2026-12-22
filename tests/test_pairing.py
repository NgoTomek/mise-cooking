"""Glasses pairing: short codes, approval on the glasses, single-use device tokens
and key-only admin routes.

Runs every contract against SQLite and the injected Firestore fake used by
test_persistence.py. A controllable clock replaces real waiting.
"""

import json
import sqlite3
import sys
import uuid
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import persistence  # noqa: E402
from persistence import FirestoreStore, PairingLimit, SQLiteStore  # noqa: E402
from server import Session, create_app  # noqa: E402
from test_persistence import RECIPE, FakeClient  # noqa: E402

KEY = "kitchen-key-for-pairing-tests"


class Clock:
    def __init__(self):
        self.value = 1_800_000_000.0

    def __call__(self):
        return self.value

    def advance(self, seconds):
        self.value += seconds


@pytest.fixture(params=["sqlite", "fake-firestore"])
def store_factory(request, tmp_path):
    if request.param == "sqlite":
        path = tmp_path / "pairing.sqlite3"
        factory = lambda: SQLiteStore(path)
        factory.path = path
        return factory
    client = FakeClient()
    namespace = "test-" + uuid.uuid4().hex
    factory = lambda: FirestoreStore(namespace=namespace, client=client, transaction_runner=client.transactional)
    factory.client = client
    return factory


@pytest.fixture
def clock():
    return Clock()


@pytest.fixture
def make_client(store_factory, clock, tmp_path, monkeypatch):
    for name in ("MISE_ACCESS_TOKEN", "MISE_OPEN_KITCHEN", "MEALIE_URL", "MEALIE_API_TOKEN", "OPENAI_API_KEY", "K_SERVICE"):
        monkeypatch.delenv(name, raising=False)
    seed = tmp_path / "seed.json"
    seed.write_text(json.dumps([RECIPE]))
    clients = []

    def build(token=KEY, open_cooking=False):
        store = store_factory()
        app = create_app(store=store, storage=store.kind, seed_path=seed, access_token=token,
                         open_cooking=open_cooking, clock=clock)
        client = TestClient(app, base_url="http://127.0.0.1")
        client.__enter__()
        client.store = store
        clients.append(client)
        return client

    yield build
    for client in clients:
        client.__exit__(None, None, None)


def key_header(value=KEY):
    return {"Authorization": f"Bearer {value}"}


def pair_header(pair_id):
    return {"X-Mise-Pair": pair_id}


def approve(client, pair_id):
    return client.post("/api/pair/approve", headers=pair_header(pair_id))


def pair(client, clock=None):
    started = client.post("/api/pair/start").json()
    assert client.post("/api/pair/claim", json={"code": started["code"]}, headers=key_header()).status_code == 200
    paired = approve(client, started["pairId"]).json()
    assert paired["state"] == "paired"
    return paired["deviceToken"]


def test_status_reports_pairing_availability(make_client):
    assert make_client().get("/api/status").json()["pairingAvailable"] is True
    assert make_client(token="").get("/api/status").json()["pairingAvailable"] is False
    opened = make_client(open_cooking=True).get("/api/status").json()
    assert opened["pairingAvailable"] is True and opened["authRequired"] is False


def test_local_kitchen_without_key_does_not_pair(make_client):
    client = make_client(token="")
    for response in (client.post("/api/pair/start"),
                     client.get("/api/pair/status", headers={"X-Mise-Pair": "x" * 43}),
                     client.post("/api/pair/approve", headers={"X-Mise-Pair": "x" * 43}),
                     client.post("/api/pair/decline", headers={"X-Mise-Pair": "x" * 43}),
                     client.post("/api/pair/claim", json={"code": "1234"}),
                     client.get("/api/pair/claim-status", headers={"X-Mise-Claim": "x" * 43}),
                     client.get("/api/devices"), client.delete("/api/devices")):
        assert response.status_code == 400
        assert response.json()["detail"] == "Pairing needs a kitchen key."


def test_happy_path_delivers_device_token_once(make_client, clock):
    client = make_client()
    started = client.post("/api/pair/start")
    assert started.status_code == 200
    body = started.json()
    assert set(body) == {"code", "pairId", "expiresAt"}
    assert len(body["code"]) == 4 and body["code"].isdigit()
    assert len(body["pairId"]) >= 43
    assert body["expiresAt"] == (clock() + 300) * 1000
    status = client.get("/api/pair/status", headers={"X-Mise-Pair": body["pairId"]}).json()
    assert status == {"state": "pending", "expiresAt": body["expiresAt"]}
    claimed = client.post("/api/pair/claim", json={"code": body["code"]}, headers=key_header())
    assert claimed.status_code == 200
    assert set(claimed.json()) == {"claimed", "claimId", "expiresAt"} and len(claimed.json()["claimId"]) >= 43
    # Claimed: the glasses are asked to approve; no token yet.
    waiting = client.get("/api/pair/status", headers={"X-Mise-Pair": body["pairId"]}).json()
    assert waiting == {"state": "claimed", "phone": "phone or computer", "expiresAt": (clock() + 120) * 1000}
    paired = approve(client, body["pairId"])
    assert paired.status_code == 200 and paired.headers["cache-control"] == "no-store"
    paired = paired.json()
    assert paired["state"] == "paired" and len(paired["deviceToken"]) >= 43
    assert set(paired) == {"state", "deviceToken"}
    # Single use: a second approval and later polls get nothing, and the code cannot be claimed again.
    assert approve(client, body["pairId"]).status_code == 409
    assert client.get("/api/pair/status", headers={"X-Mise-Pair": body["pairId"]}).json() == {"state": "expired"}
    assert client.post("/api/pair/claim", json={"code": body["code"]}, headers=key_header()).status_code == 404
    assert client.get("/api/recipes", headers=key_header(paired["deviceToken"])).status_code == 200


def test_secrets_are_stored_only_as_hashes(make_client, store_factory):
    client = make_client()
    started = client.post("/api/pair/start").json()
    claim_id = client.post("/api/pair/claim", json={"code": started["code"]}, headers=key_header()).json()["claimId"]
    pending_dump = dump_storage(store_factory)
    assert started["pairId"] not in pending_dump and claim_id not in pending_dump
    device_token = approve(client, started["pairId"]).json()["deviceToken"]
    dumped = dump_storage(store_factory)
    assert device_token not in dumped and started["pairId"] not in dumped and claim_id not in dumped
    assert persistence.hashlib.sha256(device_token.encode()).hexdigest() in dumped


def dump_storage(store_factory) -> str:
    if hasattr(store_factory, "path"):
        with sqlite3.connect(store_factory.path) as connection:
            return "\n".join(connection.iterdump())
    return json.dumps(store_factory.client.documents) + json.dumps(list(store_factory.client.documents))


def test_expired_code_cannot_be_claimed_and_reports_expired(make_client, clock):
    client = make_client()
    started = client.post("/api/pair/start").json()
    clock.advance(299)
    assert client.get("/api/pair/status", headers={"X-Mise-Pair": started["pairId"]}).json()["state"] == "pending"
    clock.advance(2)
    assert client.get("/api/pair/status", headers={"X-Mise-Pair": started["pairId"]}).json() == {"state": "expired"}
    refused = client.post("/api/pair/claim", json={"code": started["code"]}, headers=key_header())
    assert refused.status_code == 404
    unknown = client.get("/api/pair/status", headers={"X-Mise-Pair": "y" * 43}).json()
    assert unknown == {"state": "expired"}


def test_claim_after_near_expiry_still_collectable(make_client, clock):
    client = make_client()
    started = client.post("/api/pair/start").json()
    clock.advance(295)
    assert client.post("/api/pair/claim", json={"code": started["code"]}, headers=key_header()).status_code == 200
    clock.advance(30)  # past the original expiry: a claimed code can still be approved briefly
    assert client.get("/api/pair/status", headers={"X-Mise-Pair": started["pairId"]}).json()["state"] == "claimed"
    assert approve(client, started["pairId"]).json()["state"] == "paired"


def test_claim_requires_the_kitchen_key(make_client):
    client = make_client()
    token = pair(client)
    started = client.post("/api/pair/start").json()
    assert client.post("/api/pair/claim", json={"code": started["code"]}).status_code == 401
    assert client.post("/api/pair/claim", json={"code": started["code"]}, headers=key_header("wrong")).status_code == 401
    assert client.post("/api/pair/claim", json={"code": started["code"]}, headers=key_header(token)).status_code == 403
    # The code is still live for the owner.
    assert client.get("/api/pair/status", headers={"X-Mise-Pair": started["pairId"]}).json()["state"] == "pending"


def test_open_kitchen_alone_cannot_claim_or_manage_devices(make_client):
    client = make_client(open_cooking=True)
    started = client.post("/api/pair/start").json()
    assert client.get("/api/session").status_code == 200  # cooking is open
    assert client.post("/api/pair/claim", json={"code": started["code"]}).status_code == 401
    assert client.get("/api/devices").status_code == 401
    assert client.delete("/api/devices").status_code == 401
    assert client.post("/api/pair/claim", json={"code": started["code"]}, headers=key_header()).status_code == 200


def test_malformed_codes_are_rejected(make_client):
    client = make_client()
    for code in ("123", "12345", "123456", "abcd", "12 4", 1234):
        assert client.post("/api/pair/claim", json={"code": code}, headers=key_header()).status_code == 422


def test_failed_claim_limit(make_client, clock):
    client = make_client()
    started = client.post("/api/pair/start").json()
    wrong = f"{(int(started['code']) + 1) % 10000:04d}"
    for _ in range(10):
        response = client.post("/api/pair/claim", json={"code": wrong}, headers=key_header())
        assert response.status_code == 404
        assert response.json()["detail"] == "That code did not match. Check the code on your glasses and try again."
    blocked = client.post("/api/pair/claim", json={"code": started["code"]}, headers=key_header())
    assert blocked.status_code == 429
    clock.advance(601)
    fresh = client.post("/api/pair/start").json()
    assert client.post("/api/pair/claim", json={"code": fresh["code"]}, headers=key_header()).status_code == 200


def test_successful_claims_do_not_count_towards_the_limit(make_client):
    client = make_client()
    for _ in range(12):
        pair(client)
    assert len(client.get("/api/devices", headers=key_header()).json()["devices"]) == 12


def test_live_pending_cap_gives_way_to_new_codes(make_client, clock):
    """A full pool evicts the oldest unclaimed code instead of refusing."""
    client = make_client()
    for index in range(persistence.MAX_LIVE_PAIRINGS):
        client.store.create_pairing(f"hash-{index}", clock() + index / 1000, lambda index=index: f"{index:04d}")
    clock.advance(1)
    started = client.post("/api/pair/start")
    assert started.status_code == 200
    # The oldest waiting code gave way; the newest one is live and claimable.
    assert client.post("/api/pair/claim", json={"code": "0000"}, headers=key_header()).status_code == 404
    assert client.post("/api/pair/claim", json={"code": started.json()["code"]}, headers=key_header()).status_code == 200


def test_live_cap_refuses_only_when_every_code_is_claimed(make_client, clock, monkeypatch):
    monkeypatch.setattr(persistence, "MAX_LIVE_PAIRINGS", 3)
    client = make_client()
    for index in range(3):
        client.store.create_pairing(f"hash-{index}", clock(), lambda index=index: f"{index:04d}")
        assert client.store.claim_pairing(f"{index:04d}", clock())
    busy = client.post("/api/pair/start")
    assert busy.status_code == 429 and busy.json()["detail"] == "Pairing is busy. Try again in a few minutes."
    with pytest.raises(PairingLimit):
        client.store.create_pairing("one-more", clock(), lambda: "9999")
    clock.advance(301 + 120)  # expired codes free their slots
    assert client.post("/api/pair/start").status_code == 200


def test_start_rate_limit_per_client(make_client, clock):
    client = make_client()
    for _ in range(20):
        assert client.post("/api/pair/start").status_code == 200
        clock.advance(20)  # each code expires before the cap matters
    limited = client.post("/api/pair/start")
    assert limited.status_code == 429
    assert limited.json()["detail"] == "Too many pairing codes. Wait a few minutes and try again."
    clock.advance(600)
    assert client.post("/api/pair/start").status_code == 200


def test_codes_are_unique_among_live_pairings(make_client, clock):
    client = make_client()
    codes = iter(["1234", "1234", "1234", "5678"])
    first = client.store.create_pairing("first", clock(), lambda: next(codes))
    second = client.store.create_pairing("second", clock(), lambda: next(codes))
    assert first["code"] == "1234" and second["code"] == "5678"
    clock.advance(301)
    assert client.store.create_pairing("third", clock(), lambda: "1234")["code"] == "1234"


def test_device_token_cooks_but_cannot_administer(make_client):
    client = make_client()
    device = key_header(pair(client))
    assert client.get("/api/recipes", headers=device).status_code == 200
    session = client.get("/api/session", headers=device)
    assert session.status_code == 200
    assert client.put("/api/session", json=session.json(), headers=device).status_code == 200
    assert client.post("/api/help", json={"recipeId": RECIPE["id"], "stepIndex": 0, "question": "What is the next step?"},
                       headers=device).status_code == 200
    started = client.post("/api/pair/start").json()
    refused = [
        client.post("/api/pair/claim", json={"code": started["code"]}, headers=device),
        client.get("/api/devices", headers=device),
        client.delete("/api/devices", headers=device),
        client.put(f"/api/recipes/{RECIPE['id']}", json=RECIPE, headers=device),
        client.post("/api/import-text", json={"title": "x", "text": "Ingredients:\nsalt\n\nSteps:\nMix."}, headers=device),
        client.post("/api/import", json={"url": "https://example.com"}, headers=device),
        client.get("/api/glasses-connection", headers=device),
        client.get("/api/mealie/recipes", headers=device),
        client.post("/api/mealie/import", json={"slug": "x"}, headers=device),
    ]
    assert [response.status_code for response in refused] == [403] * len(refused)
    assert all(response.json()["detail"] == "This needs the kitchen key." for response in refused)
    assert len(client.get("/api/devices", headers=key_header()).json()["devices"]) == 1


def test_list_devices_never_exposes_tokens(make_client, clock):
    client = make_client()
    token = pair(client)
    listed = client.get("/api/devices", headers=key_header())
    assert listed.status_code == 200
    devices = listed.json()["devices"]
    assert devices == [{"label": "Glasses", "createdAt": clock() * 1000, "lastSeen": clock() * 1000}]
    assert token not in listed.text
    assert persistence.hashlib.sha256(token.encode()).hexdigest() not in listed.text


def test_forget_revokes_device_tokens_and_uncollected_claims(make_client):
    client = make_client()
    token = pair(client)
    waiting = client.post("/api/pair/start").json()
    client.post("/api/pair/claim", json={"code": waiting["code"]}, headers=key_header())
    forgotten = client.delete("/api/devices", headers=key_header())
    assert forgotten.status_code == 200 and forgotten.json() == {"forgotten": 1}
    assert client.get("/api/session", headers=key_header(token)).status_code == 401
    assert client.get("/api/devices", headers=key_header()).json() == {"devices": []}
    assert client.get("/api/pair/status", headers={"X-Mise-Pair": waiting["pairId"]}).json() == {"state": "expired"}
    assert client.get("/api/session", headers=key_header()).status_code == 200


def test_last_seen_updates_at_most_once_a_minute(make_client, clock):
    client = make_client()
    device = key_header(pair(client))
    paired_at = clock()
    clock.advance(30)
    client.get("/api/session", headers=device)
    assert client.get("/api/devices", headers=key_header()).json()["devices"][0]["lastSeen"] == paired_at * 1000
    clock.advance(31)
    client.get("/api/session", headers=device)
    assert client.get("/api/devices", headers=key_header()).json()["devices"][0]["lastSeen"] == clock() * 1000


def test_paired_device_survives_restart(make_client, store_factory):
    token = pair(make_client())
    again = make_client()
    assert again.get("/api/session", headers=key_header(token)).status_code == 200


def test_device_token_is_not_accepted_as_a_different_secret(make_client):
    client = make_client()
    token = pair(client)
    assert client.get("/api/session", headers=key_header(token[:-1] + ("A" if token[-1] != "A" else "B"))).status_code == 401
    assert client.get("/api/session", headers={"Authorization": token}).status_code == 401
    assert client.get("/api/session", headers=key_header("x" * 300)).status_code == 401


def test_status_poll_needs_a_plausible_pair_id(make_client):
    client = make_client()
    assert client.get("/api/pair/status").status_code == 422
    assert client.get("/api/pair/status", headers={"X-Mise-Pair": "short"}).status_code == 422


def test_forget_with_nothing_paired(make_client):
    client = make_client()
    assert client.delete("/api/devices", headers=key_header()).json() == {"forgotten": 0}


def test_session_model_unchanged_by_pairing(make_client):
    client = make_client()
    pair(client)
    assert client.get("/api/session", headers=key_header()).json()["revision"] == Session().revision


def test_status_accepts_pair_id_in_a_header(make_client):
    client = make_client()
    started = client.post("/api/pair/start").json()
    client.post("/api/pair/claim", json={"code": started["code"]}, headers=key_header())
    assert client.get("/api/pair/status", headers={"X-Mise-Pair": started["pairId"]}).json()["state"] == "claimed"
    assert client.get("/api/pair/status", headers={"X-Mise-Pair": "short"}).status_code == 422
    assert client.post("/api/pair/approve", headers={"X-Mise-Pair": "short"}).status_code == 422
    assert client.get("/api/pair/claim-status", headers={**key_header(), "X-Mise-Claim": "short"}).status_code == 422


# ---- regressions ----

def test_happy_path_code_has_four_digits(make_client):
    code = make_client().post("/api/pair/start").json()["code"]
    assert len(code) == 4 and code.isdigit()


def test_forged_forwarded_for_does_not_bypass_the_start_limit(make_client, clock, monkeypatch):
    """On Cloud Run only the right-most X-Forwarded-For entry is trusted."""
    client = make_client()
    monkeypatch.setenv("K_SERVICE", "example-service")  # after start-up: only client_key reads it
    for index in range(20):
        forged = {"X-Forwarded-For": f"10.0.{index}.1, 1.2.3.4"}
        assert client.post("/api/pair/start", headers=forged).status_code == 200
    limited = client.post("/api/pair/start", headers={"X-Forwarded-For": "10.9.9.9, 1.2.3.4"})
    assert limited.status_code == 429
    assert limited.json()["detail"] == "Too many pairing codes. Wait a few minutes and try again."
    # The owner's glasses, elsewhere, still get a code.
    assert client.post("/api/pair/start", headers={"X-Forwarded-For": "5.6.7.8"}).status_code == 200


def test_ipv6_callers_share_a_limit_per_64(make_client, monkeypatch):
    client = make_client()
    monkeypatch.setenv("K_SERVICE", "example-service")
    for index in range(20):
        assert client.post("/api/pair/start", headers={"X-Forwarded-For": f"2001:db8:1:2::{index + 1:x}"}).status_code == 200
    assert client.post("/api/pair/start", headers={"X-Forwarded-For": "2001:db8:1:2::ffff"}).status_code == 429
    assert client.post("/api/pair/start", headers={"X-Forwarded-For": "2001:db8:1:3::1"}).status_code == 200


def test_one_address_cannot_lock_the_owner_out(make_client, clock, monkeypatch):
    """Codes from others never make the owner's glasses wait for a free slot."""
    monkeypatch.setattr(persistence, "MAX_LIVE_PAIRINGS", 20)
    client = make_client()
    monkeypatch.setenv("K_SERVICE", "example-service")
    for index in range(20):
        assert client.post("/api/pair/start", headers={"X-Forwarded-For": f"9.9.{index}.9"}).status_code == 200
    owner = client.post("/api/pair/start", headers={"X-Forwarded-For": "5.6.7.8"})
    assert owner.status_code == 200
    assert client.post("/api/pair/claim", json={"code": owner.json()["code"]}, headers=key_header()).status_code == 200


def test_pair_id_in_the_url_is_refused(make_client):
    client = make_client()
    started = client.post("/api/pair/start").json()
    client.post("/api/pair/claim", json={"code": started["code"]}, headers=key_header())
    assert client.get("/api/pair/status", params={"pairId": started["pairId"]}).status_code == 422
    assert client.post("/api/pair/approve", params={"pairId": started["pairId"]}).status_code == 422
    # Nothing was consumed: the header form still approves and collects the pass.
    assert client.get("/api/pair/status", headers={"X-Mise-Pair": started["pairId"]}).json()["state"] == "claimed"
    assert approve(client, started["pairId"]).json()["state"] == "paired"


def test_device_cap_counts_claimed_codes_awaiting_collection(make_client, monkeypatch):
    monkeypatch.setattr(persistence, "MAX_DEVICES", 2)
    client = make_client()
    pair(client)
    waiting = [client.post("/api/pair/start").json() for _ in range(3)]
    assert client.post("/api/pair/claim", json={"code": waiting[0]["code"]}, headers=key_header()).status_code == 200
    over = client.post("/api/pair/claim", json={"code": waiting[1]["code"]}, headers=key_header())
    assert over.status_code == 409
    for started in waiting:
        approve(client, started["pairId"])
    assert len(client.get("/api/devices", headers=key_header()).json()["devices"]) == 2


def test_only_an_approval_mints_a_pass(make_client, monkeypatch):
    import server
    client = make_client()
    minted = []
    real = server.secrets.token_urlsafe
    monkeypatch.setattr(server.secrets, "token_urlsafe", lambda size=None: minted.append(size) or real(size))
    started = client.post("/api/pair/start").json()
    minted.clear()
    for pair_id in (started["pairId"], "z" * 43):
        client.get("/api/pair/status", headers={"X-Mise-Pair": pair_id})
        client.post("/api/pair/approve", headers={"X-Mise-Pair": pair_id})  # nothing claimed yet
    assert minted == []
    client.post("/api/pair/claim", json={"code": started["code"]}, headers=key_header())
    minted.clear()  # the claim mints its own claim ID
    assert client.get("/api/pair/status", headers={"X-Mise-Pair": started["pairId"]}).json()["state"] == "claimed"
    assert minted == []
    assert approve(client, started["pairId"]).json()["state"] == "paired"
    assert len(minted) == 1


def test_sqlite_status_poll_takes_no_write_lock(tmp_path):
    store = SQLiteStore(tmp_path / "lock.sqlite3")
    store.initialise([RECIPE], Session().model_dump())
    now = 1_800_000_000.0
    store.create_pairing("waiting", now, lambda: "1234")
    store.create_pairing("entered", now, lambda: "5678")
    assert store.claim_pairing("5678", now, "claim-hash", "iPhone")
    holder = sqlite3.connect(tmp_path / "lock.sqlite3", timeout=0)
    holder.execute("BEGIN IMMEDIATE")  # a session save in progress
    try:
        original = persistence.sqlite_connection

        def quick(path):
            connection = sqlite3.connect(path, timeout=0.2)
            connection.row_factory = sqlite3.Row
            return _closing(connection)
        persistence.sqlite_connection = quick
        try:
            assert store.pairing_status("unknown", now) == {"state": "expired"}
            assert store.pairing_status("waiting", now)["state"] == "pending"
            assert store.pairing_status("entered", now) == {"state": "claimed", "expires_at": now + 120, "label": "iPhone"}
            assert store.claim_status("claim-hash", now) == "waiting"
        finally:
            persistence.sqlite_connection = original
    finally:
        holder.rollback()
        holder.close()


class _closing:
    def __init__(self, connection):
        self.connection = connection

    def __enter__(self):
        return self.connection.__enter__()

    def __exit__(self, *exc):
        try:
            return self.connection.__exit__(*exc)
        finally:
            self.connection.close()


def test_rate_limiter_table_is_bounded():
    from server import RateLimiter
    clock = Clock()
    limiter = RateLimiter(20, 600, clock, max_keys=100)
    for index in range(100):
        assert limiter.hit(f"client-{index}")
    assert not limiter.hit("one-more")  # full of fresh clients: refused, not tracked
    assert len(limiter.hits) == 100
    assert limiter.hit("client-5")  # known clients are unaffected
    clock.advance(601)
    assert limiter.hit("one-more")  # stale clients were pruned
    assert len(limiter.hits) == 1


def test_rate_limiter_prunes_at_most_once_per_interval():
    from server import RateLimiter
    clock = Clock()
    limiter = RateLimiter(20, 600, clock, max_keys=50)
    for index in range(50):
        limiter.hit(f"client-{index}")
    scans = []
    original = limiter.hits
    limiter.hits = type("Counted", (dict,), {"items": lambda self: scans.append(1) or dict.items(self)})(original)
    for index in range(200):
        limiter.hit(f"new-{index}")
    assert len(scans) == 1


# ---- approval on the glasses, claim status and rotating codes ----

def claim(client, code, agent=None):
    headers = key_header()
    if agent:
        headers["User-Agent"] = agent
    return client.post("/api/pair/claim", json={"code": code}, headers=headers)


def claim_status(client, claim_id, headers=None):
    return client.get("/api/pair/claim-status", headers={**(key_header() if headers is None else headers), "X-Mise-Claim": claim_id})


@pytest.mark.parametrize("agent, label", [
    ("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15", "iPhone"),
    ("Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 Safari/605.1.15", "Mac"),
    ("Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/130 Mobile", "Android phone"),
    ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130", "phone or computer"),
])
def test_claimed_status_names_the_phone_only_coarsely(make_client, agent, label):
    client = make_client()
    started = client.post("/api/pair/start").json()
    assert claim(client, started["code"], agent).status_code == 200
    status = client.get("/api/pair/status", headers=pair_header(started["pairId"])).json()
    assert status["state"] == "claimed" and status["phone"] == label
    assert "deviceToken" not in status


def test_phone_follows_its_claim_to_paired(make_client):
    client = make_client()
    started = client.post("/api/pair/start").json()
    claim_id = claim(client, started["code"]).json()["claimId"]
    assert claim_status(client, claim_id).json() == {"state": "waiting"}
    assert approve(client, started["pairId"]).json()["state"] == "paired"
    assert claim_status(client, claim_id).json() == {"state": "paired"}
    assert claim_status(client, "u" * 43).json() == {"state": "expired"}


def test_claim_status_needs_the_kitchen_key(make_client):
    client = make_client()
    token = pair(client)
    started = client.post("/api/pair/start").json()
    claim_id = claim(client, started["code"]).json()["claimId"]
    assert claim_status(client, claim_id, headers={}).status_code == 401
    assert claim_status(client, claim_id, headers=key_header(token)).status_code == 403
    assert client.get("/api/pair/claim-status", headers=key_header()).status_code == 422
    assert client.get("/api/pair/claim-status", params={"claimId": claim_id}, headers=key_header()).status_code == 422


def test_decline_rejects_the_claim_and_kills_the_code(make_client):
    client = make_client()
    started = client.post("/api/pair/start").json()
    claim_id = claim(client, started["code"]).json()["claimId"]
    declined = client.post("/api/pair/decline", headers=pair_header(started["pairId"]))
    assert declined.status_code == 200 and declined.json() == {"state": "declined"}
    assert claim_status(client, claim_id).json() == {"state": "declined"}
    # Dead for everyone: no approval, no second decline, no new claim, no device.
    assert approve(client, started["pairId"]).status_code == 409
    assert client.post("/api/pair/decline", headers=pair_header(started["pairId"])).status_code == 409
    assert client.get("/api/pair/status", headers=pair_header(started["pairId"])).json() == {"state": "expired"}
    assert claim(client, started["code"]).status_code == 404
    assert client.get("/api/devices", headers=key_header()).json() == {"devices": []}


def test_only_the_pairing_id_can_approve_or_decline(make_client):
    client = make_client()
    device = pair(client)
    started = client.post("/api/pair/start").json()
    claim_id = claim(client, started["code"]).json()["claimId"]
    for action in ("approve", "decline"):
        # The kitchen key or a device token is not a pairing ID.
        assert client.post(f"/api/pair/{action}", headers=key_header()).status_code == 422
        assert client.post(f"/api/pair/{action}", headers=key_header(device)).status_code == 422
        # Neither is the phone's own claim ID, nor a made-up ID.
        assert client.post(f"/api/pair/{action}", headers={**key_header(), "X-Mise-Pair": claim_id}).status_code == 409
        assert client.post(f"/api/pair/{action}", headers=pair_header("q" * 43)).status_code == 409
    assert client.get("/api/pair/status", headers=pair_header(started["pairId"])).json()["state"] == "claimed"
    assert len(client.get("/api/devices", headers=key_header()).json()["devices"]) == 1
    # The glasses' own ID approves, without any key.
    assert approve(client, started["pairId"]).json()["state"] == "paired"


def test_a_waiting_code_cannot_be_approved_before_a_phone_claims_it(make_client):
    client = make_client()
    started = client.post("/api/pair/start").json()
    assert approve(client, started["pairId"]).status_code == 409
    assert client.post("/api/pair/decline", headers=pair_header(started["pairId"])).status_code == 409
    assert client.get("/api/pair/status", headers=pair_header(started["pairId"])).json()["state"] == "pending"
    assert claim(client, started["code"]).status_code == 200


def test_unapproved_claims_expire(make_client, clock):
    client = make_client()
    started = client.post("/api/pair/start").json()
    claim_id = claim(client, started["code"]).json()["claimId"]
    clock.advance(persistence.CLAIM_COLLECT_SECONDS - 1)
    assert client.get("/api/pair/status", headers=pair_header(started["pairId"])).json()["state"] == "claimed"
    clock.advance(2)
    assert client.get("/api/pair/status", headers=pair_header(started["pairId"])).json() == {"state": "expired"}
    assert claim_status(client, claim_id).json() == {"state": "expired"}
    assert approve(client, started["pairId"]).status_code == 409
    assert client.get("/api/devices", headers=key_header()).json() == {"devices": []}


def test_claiming_shortens_a_long_lived_code_to_the_approval_window(make_client, clock):
    client = make_client()
    started = client.post("/api/pair/start").json()
    assert claim(client, started["code"]).json()["expiresAt"] == (clock() + 120) * 1000
    clock.advance(121)  # the code itself had minutes left
    assert approve(client, started["pairId"]).status_code == 409


def test_rotation_replaces_the_waiting_code(make_client):
    client = make_client()
    first = client.post("/api/pair/start").json()
    second = client.post("/api/pair/start", headers=pair_header(first["pairId"]))
    assert second.status_code == 200
    second = second.json()
    assert second["pairId"] != first["pairId"]
    # The old ID is dead at once; the new code pairs.
    assert client.get("/api/pair/status", headers=pair_header(first["pairId"])).json() == {"state": "expired"}
    assert approve(client, first["pairId"]).status_code == 409
    assert claim(client, second["code"]).status_code == 200
    assert approve(client, second["pairId"]).json()["state"] == "paired"


def test_rotation_retires_the_old_row_after_its_grace(make_client, store_factory, clock):
    client = make_client()
    first = client.post("/api/pair/start").json()
    old_hash = persistence.hashlib.sha256(first["pairId"].encode()).hexdigest()
    assert old_hash in dump_storage(store_factory)
    client.post("/api/pair/start", headers=pair_header(first["pairId"]))
    clock.advance(persistence.ROTATION_GRACE_SECONDS + 1)
    client.post("/api/pair/start")
    assert old_hash not in dump_storage(store_factory)


def test_rotation_keeps_a_code_a_phone_just_claimed(make_client):
    client = make_client()
    started = client.post("/api/pair/start").json()
    claim_id = claim(client, started["code"]).json()["claimId"]
    refused = client.post("/api/pair/start", headers=pair_header(started["pairId"]))
    assert refused.status_code == 409 and refused.json()["detail"] == "This code was just entered on a phone."
    assert client.get("/api/pair/status", headers=pair_header(started["pairId"])).json()["state"] == "claimed"
    assert claim_status(client, claim_id).json() == {"state": "waiting"}


def test_rotating_an_unknown_or_expired_code_just_starts_one(make_client, clock):
    client = make_client()
    stale = client.post("/api/pair/start").json()
    clock.advance(301)
    fresh = client.post("/api/pair/start", headers=pair_header(stale["pairId"]))
    assert fresh.status_code == 200
    assert client.post("/api/pair/start", headers=pair_header("n" * 43)).status_code == 200


def test_rotations_have_their_own_allowance(make_client, clock):
    """About one rotation a minute does not use up the new-code limit."""
    client = make_client()
    current = client.post("/api/pair/start").json()
    for _ in range(30):
        rotated = client.post("/api/pair/start", headers=pair_header(current["pairId"]))
        assert rotated.status_code == 200
        current = rotated.json()
    limited = client.post("/api/pair/start", headers=pair_header(current["pairId"]))
    assert limited.status_code == 429
    # New codes (not rotations) still have their own 20, minus the first one.
    for _ in range(19):
        assert client.post("/api/pair/start").status_code == 200
        clock.advance(1)
    assert client.post("/api/pair/start").status_code == 429


def test_forged_rotation_ids_count_as_new_codes(make_client):
    client = make_client()
    for index in range(20):
        assert client.post("/api/pair/start", headers=pair_header(f"{index:02d}" + "f" * 41)).status_code == 200
    assert client.post("/api/pair/start", headers=pair_header("g" * 43)).status_code == 429


def test_full_pool_keeps_finished_rows_and_evicts_the_oldest_waiting_code(make_client, clock, monkeypatch):
    monkeypatch.setattr(persistence, "MAX_LIVE_PAIRINGS", 3)
    client = make_client()
    store = client.store
    store.create_pairing("waiting", clock(), lambda: "0001")
    store.create_pairing("declined", clock() + 0.001, lambda: "0002")
    store.create_pairing("claimed", clock() + 0.002, lambda: "0003")
    assert store.claim_pairing("0002", clock(), "c2", "Mac") and store.claim_pairing("0003", clock(), "c3", "Mac")
    assert store.decline_pairing("declined", clock())["state"] == "declined"
    # Pool: one waiting + one claimed (the declined row does not count).
    store.create_pairing("newest", clock() + 1, lambda: "0004")
    assert store.pairing_status("waiting", clock())["state"] == "pending"
    assert store.claim_status("c2", clock()) == "declined"
    store.create_pairing("newer", clock() + 2, lambda: "0005")
    assert store.pairing_status("waiting", clock()) == {"state": "expired"}  # the oldest waiting code gave way
    assert store.claim_status("c2", clock()) == "declined"  # the outcome is never pushed out
    assert store.pairing_status("claimed", clock())["state"] == "claimed"  # a claim never gives way


@pytest.mark.parametrize("outcome", ["paired", "declined"])
def test_a_full_pool_of_new_codes_cannot_erase_the_phones_outcome(make_client, clock, outcome):
    """An outsider can start MAX_LIVE_PAIRINGS codes without the key; the owner's phone must still read its outcome."""
    client = make_client()
    started = client.post("/api/pair/start").json()
    claim_id = claim(client, started["code"]).json()["claimId"]
    decided = approve(client, started["pairId"]) if outcome == "paired" else client.post(
        "/api/pair/decline", headers=pair_header(started["pairId"]))
    assert decided.status_code == 200
    # The per-address start limit is the same size as the pool; many
    # addresses can fill it, so fill it directly and then once more by HTTP.
    for index in range(persistence.MAX_LIVE_PAIRINGS):
        client.store.create_pairing(f"outsider-{index}", clock() + index / 1000, lambda index=index: f"9{index:03d}")
    assert client.post("/api/pair/start").status_code == 200
    assert claim_status(client, claim_id).json() == {"state": outcome}


def test_a_code_entered_just_after_it_rotated_reaches_the_same_glasses(make_client, clock):
    """The owner read the old code, the glasses rotated, the owner submitted a few seconds later."""
    client = make_client()
    old = client.post("/api/pair/start").json()
    clock.advance(60)
    new = client.post("/api/pair/start", headers=pair_header(old["pairId"])).json()
    clock.advance(persistence.ROTATION_GRACE_SECONDS - 5)
    late = claim(client, old["code"], agent="Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)")
    assert late.status_code == 200
    # The glasses now poll the new pairing ID: that one asks for approval.
    assert client.get("/api/pair/status", headers=pair_header(new["pairId"])).json()["state"] == "claimed"
    assert approve(client, old["pairId"]).status_code == 409
    paired = approve(client, new["pairId"])
    assert paired.status_code == 200
    assert claim_status(client, late.json()["claimId"]).json() == {"state": "paired"}
    # Both codes are used up.
    assert claim(client, old["code"]).status_code == 404
    assert claim(client, new["code"]).status_code == 404


def test_a_rotated_code_after_its_grace_is_dead(make_client, clock):
    client = make_client()
    old = client.post("/api/pair/start").json()
    new = client.post("/api/pair/start", headers=pair_header(old["pairId"])).json()
    clock.advance(persistence.ROTATION_GRACE_SECONDS + 1)
    if old["code"] != new["code"]:
        assert claim(client, old["code"]).status_code == 404
    assert claim(client, new["code"]).status_code == 200


def test_a_rotated_code_whose_successor_is_taken_is_not_a_wrong_guess(make_client, clock):
    client = make_client()
    old = client.post("/api/pair/start").json()
    new = client.post("/api/pair/start", headers=pair_header(old["pairId"])).json()
    assert claim(client, new["code"]).status_code == 200  # someone entered the new code first
    for _ in range(12):
        late = claim(client, old["code"])
        assert late.status_code == 410
        assert late.json()["detail"] == "Your glasses just showed a new code. Enter the new one."
    # None of those counted towards the wrong-code lockout.
    fresh = client.post("/api/pair/start").json()
    assert claim(client, fresh["code"]).status_code == 200


def test_phone_cancel_withdraws_the_claim(make_client, store_factory):
    client = make_client()
    started = client.post("/api/pair/start").json()
    claim_id = claim(client, started["code"]).json()["claimId"]
    cancel = lambda headers=None: client.post("/api/pair/claim-cancel", headers={
        **(key_header() if headers is None else headers), "X-Mise-Claim": claim_id})
    assert cancel({}).status_code == 401  # needs the kitchen key
    assert cancel().json() == {"state": "cancelled"}
    assert client.get("/api/pair/status", headers=pair_header(started["pairId"])).json() == {"state": "cancelled"}
    assert approve(client, started["pairId"]).status_code == 409
    assert client.get("/api/devices", headers=key_header()).json()["devices"] == []
    assert claim(client, started["code"]).status_code == 404
    assert cancel().json() == {"state": "cancelled"}  # idempotent


def test_phone_cancel_after_approval_reports_paired(make_client):
    client = make_client()
    started = client.post("/api/pair/start").json()
    claim_id = claim(client, started["code"]).json()["claimId"]
    assert approve(client, started["pairId"]).status_code == 200
    assert client.post("/api/pair/claim-cancel", headers={**key_header(), "X-Mise-Claim": claim_id}).json() == {"state": "paired"}
    assert len(client.get("/api/devices", headers=key_header()).json()["devices"]) == 1


def test_glasses_cancel_kills_their_waiting_code(make_client):
    client = make_client()
    started = client.post("/api/pair/start").json()
    assert client.post("/api/pair/cancel").status_code == 422
    assert client.post("/api/pair/cancel", headers=pair_header(started["pairId"])).status_code == 200
    assert client.get("/api/pair/status", headers=pair_header(started["pairId"])).json() == {"state": "expired"}
    assert claim(client, started["code"]).status_code == 404
    # A claimed code is not the glasses' to cancel this way.
    other = client.post("/api/pair/start").json()
    assert claim(client, other["code"]).status_code == 200
    client.post("/api/pair/cancel", headers=pair_header(other["pairId"]))
    assert client.get("/api/pair/status", headers=pair_header(other["pairId"])).json()["state"] == "claimed"


def test_glasses_reload_resumes_rotation_with_the_remembered_pairing_id(make_client):
    """After a reload the glasses send their remembered pairing ID: the old code is retired, not left for 300 s."""
    client = make_client()
    before = client.post("/api/pair/start").json()
    after = client.post("/api/pair/start", headers=pair_header(before["pairId"]))
    assert after.status_code == 200
    assert client.get("/api/pair/status", headers=pair_header(before["pairId"])).json() == {"state": "expired"}


def test_existing_sqlite_pairings_gain_approval_states(tmp_path):
    path = tmp_path / "old.sqlite3"
    with sqlite3.connect(path) as connection:
        connection.execute("CREATE TABLE pairings (pair_hash TEXT PRIMARY KEY, code TEXT NOT NULL, expires_at REAL NOT NULL, claimed INTEGER NOT NULL DEFAULT 0, created_at REAL NOT NULL)")
        connection.execute("INSERT INTO pairings VALUES ('old-waiting', '1111', 2e9, 0, 1)")
        connection.execute("INSERT INTO pairings VALUES ('old-claimed', '2222', 2e9, 1, 1)")
    connection.close()
    store = SQLiteStore(path)
    store.initialise([RECIPE], Session().model_dump())
    store.initialise([RECIPE], Session().model_dump())  # idempotent
    now = 1_800_000_000.0
    assert store.pairing_status("old-waiting", now)["state"] == "pending"
    assert store.pairing_status("old-claimed", now) == {"state": "claimed", "expires_at": 2e9, "label": ""}
    assert store.approve_pairing("old-claimed", now, {"token_hash": "t" * 64, "label": "Glasses"})["state"] == "paired"


def test_firestore_rows_written_before_approval_are_read_as_claimed():
    assert persistence.row_state({"claimed": True}) == "claimed"
    assert persistence.row_state({"claimed": False}) == "pending"
    assert persistence.row_state({"claimed": True, "state": "declined"}) == "declined"
