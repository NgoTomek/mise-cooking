"""Storage contracts run against SQLite and an injected atomic Firestore fake.

Set FIRESTORE_EMULATOR_HOST=127.0.0.1:8787 to run the same contracts against
Google's real emulator too. Emulator tests use a fixed demo-only project plus a
unique namespace; they never use ADC, a deployed project, or the user's database.
The fake tests application transaction logic, not Google's networking/retry SDK.
"""

from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
import json
import os
import threading
import uuid

from fastapi.testclient import TestClient
import pytest

from persistence import FirestoreStore, SQLiteStore, PayloadTooLarge, RevisionConflict
from server import Recipe, Session, create_app


RECIPE = Recipe.model_validate({
    "id": "video-pasta", "title": "Video pasta", "ingredients": ["100g pasta", "Water"],
    "steps": [{"text": "Boil water"}, {"text": "Cook pasta", "timerSeconds": 60}],
}).model_dump()


class Snapshot:
    def __init__(self, data):
        self.exists = data is not None
        self.data = deepcopy(data)

    def to_dict(self):
        return deepcopy(self.data)


class Reference:
    def __init__(self, client, path):
        self.client, self.path = client, path

    def collection(self, name):
        return Collection(self.client, self.path + "/" + name)

    def get(self, transaction=None):
        # Mirror Firestore's restriction, catching accidental reads after writes.
        assert transaction is None or not transaction.writes
        return Snapshot(self.client.documents.get(self.path))


class Collection:
    def __init__(self, client, path):
        self.client, self.path = client, path

    def document(self, name):
        assert "/" not in name
        return Reference(self.client, self.path + "/" + name)

    def stream(self, transaction=None):
        assert transaction is None or not transaction.writes
        prefix = self.path + "/"
        return [Snapshot(value) for path, value in self.client.documents.items()
                if path.startswith(prefix) and "/" not in path[len(prefix):]]


class Transaction:
    def __init__(self, client):
        self.client = client
        self.writes = []

    def create(self, reference, data):
        assert reference.path not in self.client.documents
        self.set(reference, data)

    def set(self, reference, data):
        self.writes.append((reference.path, deepcopy(data)))

    def delete(self, reference):
        self.writes.append((reference.path, None))


class FakeClient:
    def __init__(self):
        self.documents = {}
        self.lock = threading.Lock()
        self.fail_next_commit = False
        self.retry_next_commit = False

    def collection(self, name):
        return Collection(self, name)

    def transaction(self):
        return Transaction(self)

    @staticmethod
    def transactional(callback):
        def execute(transaction):
            client = transaction.client
            with client.lock:
                result = callback(transaction)
                if client.retry_next_commit:
                    client.retry_next_commit = False
                    transaction = Transaction(client)
                    result = callback(transaction)
                if client.fail_next_commit:
                    client.fail_next_commit = False
                    raise RuntimeError("Injected commit failure")
                for path, data in transaction.writes:
                    if data is None:
                        client.documents.pop(path, None)
                    else:
                        client.documents[path] = data
                return result
        return execute


STORE_KINDS = ["sqlite", "fake-firestore"]
if os.getenv("FIRESTORE_EMULATOR_HOST"):
    STORE_KINDS.append("emulator-firestore")


@pytest.fixture(params=STORE_KINDS)
def stores(request, tmp_path):
    """Return distinct app/store instances sharing one durable test database."""
    if request.param == "sqlite":
        return lambda: SQLiteStore(tmp_path / "disposable.sqlite3")
    namespace = "test-" + uuid.uuid4().hex
    if request.param == "fake-firestore":
        client = FakeClient()
        return lambda: FirestoreStore(namespace=namespace, client=client, transaction_runner=client.transactional)
    from google.auth.credentials import AnonymousCredentials
    from google.cloud import firestore
    host = os.environ["FIRESTORE_EMULATOR_HOST"]
    assert host.startswith(("127.0.0.1:", "localhost:")), "Tests only permit a local emulator"
    return lambda: FirestoreStore(namespace=namespace, client=firestore.Client(
        project="demo-mise-persistence", credentials=AnonymousCredentials()))


def initialised(factory):
    store = factory()
    store.initialise([RECIPE], Session().model_dump())
    return store


def test_new_app_instance_preserves_session_and_insert_only_seed(stores):
    first = initialised(stores)
    edited = dict(RECIPE, title="My edited recipe")
    first.save_recipe(edited)
    session = first.read_session()
    session["activeRecipeId"] = RECIPE["id"]
    session["notes"] = {RECIPE["id"]: "Keep this note"}
    session["feedback"] = [{"rating": 5}]
    saved = first.save_session(session, {RECIPE["id"]}, lambda *_: None)
    second = stores()
    second.initialise([dict(RECIPE, title="Updated seed title")], Session().model_dump())
    assert second.read_session() == saved
    assert second.get_recipe(RECIPE["id"]) == edited
    assert len(second.list_recipes()) == 1


def test_concurrent_seed_initialisation_is_insert_only(stores):
    # Two Cloud Run instances may start at the same time.
    with ThreadPoolExecutor(max_workers=2) as pool:
        list(pool.map(lambda _: initialised(stores), range(2)))
    store = stores()
    assert store.read_session()["revision"] == 0
    assert store.list_recipes() == [RECIPE]


def test_concurrent_revision_has_one_winner(stores):
    store = initialised(stores)
    original = store.read_session()

    def update(note):
        candidate = dict(original, notes={RECIPE["id"]: note})
        try:
            return stores().save_session(candidate, {RECIPE["id"]}, lambda *_: None)
        except RevisionConflict as exc:
            return exc

    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(update, ["first", "second"]))
    conflicts = [result for result in results if isinstance(result, RevisionConflict)]
    assert len(conflicts) == 1
    assert conflicts[0].current == store.read_session()
    assert store.read_session()["revision"] == 1
    assert original["revision"] == 0  # Transaction retry must not mutate the input.


def test_recipe_edit_keeps_cooking_snapshot_and_invalidates_stale_session(stores):
    store = initialised(stores)
    session = store.read_session()
    snapshot = {"steps": [{"text": "Saved instructions"}, {"text": "Saved second step"}]}
    session["recipes"] = {RECIPE["id"]: {"cook": snapshot, "stepIndex": 1,
        "completed": [0], "checkedIngredients": [0, 1]}}
    session["timers"] = [{"recipeId": RECIPE["id"], "stepIndex": 1, "deadline": 123456}]
    saved = store.save_session(session, {RECIPE["id"]}, lambda *_: None)
    edited = dict(RECIPE, steps=RECIPE["steps"][:1], ingredients=RECIPE["ingredients"][:1])
    store.save_recipe(edited, require_existing=True)
    current = store.read_session()
    assert current["revision"] == saved["revision"] + 1
    assert current["recipes"][RECIPE["id"]]["cook"] == snapshot
    assert current["recipes"][RECIPE["id"]]["stepIndex"] == 1
    assert current["recipes"][RECIPE["id"]]["checkedIngredients"] == [0]
    assert current["timers"] == session["timers"]
    with pytest.raises(RevisionConflict):
        store.save_session(saved, {RECIPE["id"]}, lambda *_: None)


def test_api_preserves_auth_conflicts_and_validation(stores, tmp_path):
    seed = tmp_path / "seed.json"
    seed.write_text(json.dumps([RECIPE]))
    store = stores()
    app = create_app(store=store, storage=store.kind, seed_path=seed, access_token="test-secret")
    with TestClient(app, base_url="https://mise.example.org") as client:
        assert client.get("/api/session").status_code == 401
        client.headers["Authorization"] = "Bearer test-secret"
        state = client.get("/api/session").json()
        changed = deepcopy(state)
        changed["notes"] = {RECIPE["id"]: "Saved"}
        assert client.put("/api/session", json=changed).status_code == 200
        stale = client.put("/api/session", json=state)
        assert stale.status_code == 409
        assert stale.json()["detail"]["current"]["notes"] == changed["notes"]
        invalid = client.get("/api/session").json()
        invalid["activeRecipeId"] = "unknown"
        assert client.put("/api/session", json=invalid).status_code == 404
        invalid["activeRecipeId"] = RECIPE["id"]
        invalid["recipes"] = {RECIPE["id"]: {"stepIndex": 199}}
        assert client.put("/api/session", json=invalid).status_code == 422
        assert client.get("/api/session").json()["revision"] == 1


def test_recipe_ids_are_data_not_firestore_paths(stores):
    store = initialised(stores)
    odd = dict(RECIPE, id="folder/recipe.菜[0]")
    store.save_recipe(odd)
    assert store.get_recipe(odd["id"]) == odd
    assert len(store.list_recipes()) == 2


def test_firestore_failed_commit_never_partially_writes_recipe():
    client = FakeClient()
    store = initialised(lambda: FirestoreStore(client=client, transaction_runner=client.transactional))
    before = deepcopy(client.documents)
    client.fail_next_commit = True
    with pytest.raises(RuntimeError, match="Injected"):
        store.save_recipe(dict(RECIPE, title="Must not persist"))
    assert client.documents == before


def test_firestore_callback_retry_does_not_double_increment():
    client = FakeClient()
    store = initialised(lambda: FirestoreStore(client=client, transaction_runner=client.transactional))
    client.retry_next_commit = True
    store.save_recipe(dict(RECIPE, title="Retried"))
    assert store.read_session()["revision"] == 1
    state = store.read_session()
    client.retry_next_commit = True
    store.save_session(state, set(), lambda *_: None)
    assert store.read_session()["revision"] == 2
    assert state["revision"] == 1


def test_firestore_size_limit_rolls_back_recipe_and_session():
    client = FakeClient()
    store = initialised(lambda: FirestoreStore(client=client, transaction_runner=client.transactional))
    before = deepcopy(client.documents)
    with pytest.raises(PayloadTooLarge):
        store.save_recipe(dict(RECIPE, description="菜" * 310_000))
    assert client.documents == before


@pytest.mark.parametrize("namespace", ["", "a/b", ".", "x" * 81])
def test_firestore_namespace_cannot_change_paths(namespace):
    with pytest.raises(ValueError, match="NAMESPACE"):
        FirestoreStore(namespace=namespace, client=FakeClient())


@pytest.mark.parametrize("storage,token,match", [
    ("sqlite", "secret", "SQLite would lose"),
    ("firestore", "", "MISE_ACCESS_TOKEN"),
    ("firestore", "  ", "MISE_ACCESS_TOKEN"),
])
def test_cloud_run_rejects_ephemeral_or_unauthenticated_startup(monkeypatch, tmp_path, storage, token, match):
    monkeypatch.setenv("K_SERVICE", "example-service")
    database = tmp_path / "must-not-create.sqlite3"
    with pytest.raises(RuntimeError, match=match):
        with TestClient(create_app(db_path=database, storage=storage, access_token=token)):
            pass
    assert not database.exists()


def test_cloud_configuration_passes_project_database_and_namespace(monkeypatch, tmp_path):
    captured = {}
    client = FakeClient()
    store = FirestoreStore(client=client, transaction_runner=client.transactional)
    def factory(**kwargs):
        captured.update(kwargs)
        return store
    monkeypatch.setattr("persistence.FirestoreStore", factory)
    monkeypatch.setenv("MISE_STORAGE", "firestore")
    monkeypatch.setenv("MISE_FIRESTORE_PROJECT", "demo-mise-persistence")
    monkeypatch.setenv("MISE_FIRESTORE_DATABASE", "test-database")
    monkeypatch.setenv("MISE_FIRESTORE_NAMESPACE", "pilot")
    monkeypatch.setenv("K_SERVICE", "example-service")
    with TestClient(create_app(seed_path=tmp_path / "absent.json", access_token="secret")):
        pass
    assert captured == {"project": "demo-mise-persistence", "database": "test-database", "namespace": "pilot"}


def test_unknown_storage_fails_instead_of_falling_back_to_sqlite(tmp_path):
    with pytest.raises(RuntimeError, match="MISE_STORAGE"):
        with TestClient(create_app(db_path=tmp_path / "absent.sqlite3", storage="typo")):
            pass
