"""Storage for one private Mise kitchen: local SQLite or durable Firestore.

Firestore uses the official server client with Application Default Credentials.
Transactions read before writing and may retry, so callbacks only transform local
copies. See https://firebase.google.com/docs/firestore/manage-data/transactions.
Payloads are JSON strings, preserving arbitrary recipe IDs and nested snapshots
without Firestore's nested-array, field-path, or map-depth restrictions.
"""

from __future__ import annotations

from contextlib import contextmanager
from copy import deepcopy
import hashlib
import json
from pathlib import Path
import re
import sqlite3
import time
from typing import Callable


class RecipeNotFound(Exception):
    pass


class RevisionConflict(Exception):
    def __init__(self, current: dict):
        self.current = current
        super().__init__("The session revision changed")


class PayloadTooLarge(Exception):
    pass


class PairingLimit(Exception):
    """Too many live pairing codes, or too many paired devices."""


# Glasses pairing records. Pair IDs and device tokens are stored only as
# SHA-256 hex digests; a 4-digit code is only ever meaningful while live and
# is claimed with the kitchen key, so it is stored as issued.
#
# Anyone can ask for a code, so the live pool is bounded, but a full pool
# never refuses: the oldest unclaimed code gives way (its glasses then fetch
# a new one). Only waiting and claimed codes count towards the pool; finished
# rows (paired, declined, cancelled) and rotated-out codes never push out a
# waiting code and are never pushed out by one, so a crowd of new codes cannot
# erase the outcome a phone is about to read. Four digits are quick to type on
# a phone; a small live pool keeps the chance that a mistyped code matches
# someone else's waiting glasses at most 2 * MAX_LIVE_PAIRINGS in ten thousand
# (0.4%, counting codes in their rotation grace), and claiming needs the key.
#
# A pairing moves pending -> claimed (a phone holding the key entered the
# code) -> paired (the glasses approved it and received their token, once),
# or claimed -> declined ("Not me" on the glasses). Only a pending code can be
# claimed, so a claimed, declined, paired or expired code is dead at once.
# Claimed, declined and paired rows live CLAIM_COLLECT_SECONDS more, so the
# glasses can approve and the phone can read the outcome. The glasses replace
# a pending code about once a minute (rotation); PAIRING_SECONDS is only the
# backstop for glasses that stop asking.
#
# A rotated-out code is "superseded" for ROTATION_GRACE_SECONDS: an owner who
# read it just before it changed can still enter it, and the claim lands on
# the code that replaced it (the one the same glasses now show and poll), so
# those glasses ask for approval as usual. It is then dead. A phone that
# cancels while waiting moves its claim to "cancelled", so a later Approve on
# the glasses is refused and no device is created.
CODE_DIGITS = 4
PAIRING_SECONDS = 300
CLAIM_COLLECT_SECONDS = 120
ROTATION_GRACE_SECONDS = 20
MAX_LIVE_PAIRINGS = 20
MAX_DEVICES = 50
PAIRING_STATES = ("pending", "claimed", "paired", "declined", "cancelled", "superseded")
# Rows that hold a place in the live pool.
POOL_STATES = ("pending", "claimed")


def row_state(row: dict) -> str:
    """Rows written before approval existed carry only `claimed`."""
    state = row.get("state")
    if state in PAIRING_STATES:
        return state
    return "claimed" if row.get("claimed") else "pending"


def pairing_state(row: dict | None, now: float) -> str:
    if row is None or row["expires_at"] <= now:
        return "expired"
    return row_state(row)


def claim_outcome(row: dict | None, now: float) -> str:
    """What the phone that claimed a code sees: waiting, paired, declined or expired."""
    state = pairing_state(row, now)
    return {"claimed": "waiting", "paired": "paired", "declined": "declined",
            "cancelled": "cancelled"}.get(state, "expired")


def glasses_view(row: dict | None, now: float) -> dict:
    """What the glasses holding a pairing ID see: pending, claimed, cancelled or expired.

    Declined and paired rows are only kept for the phone, and a rotated-out
    code belongs to glasses that have moved on, so these read as expired.
    """
    state = pairing_state(row, now)
    if state == "pending":
        return {"state": "pending", "expires_at": row["expires_at"]}
    if state == "claimed":
        return {"state": "claimed", "expires_at": row["expires_at"], "label": row.get("label") or ""}
    if state == "cancelled":
        return {"state": "cancelled"}
    return {"state": "expired"}


def evictable(rows: list[dict], count: int) -> list[dict]:
    """The oldest waiting codes, which give way to a new code in a full pool.

    A claimed code (a phone is waiting for the glasses to approve) never gives
    way, and neither does a finished row the phone may still be reading.
    """
    waiting = sorted((row for row in rows if row_state(row) == "pending"),
                     key=lambda row: (row["created_at"], row["pair_hash"]))
    return waiting[:count]


def pool_full(rows: list[dict]) -> int:
    """How many waiting codes must give way before one more can be added."""
    return max(0, sum(1 for row in rows if row_state(row) in POOL_STATES) - MAX_LIVE_PAIRINGS + 1)


def stale_superseded(rows: list[dict]) -> list[dict]:
    """Rotated-out codes beyond the bound, oldest first: they only lose their grace."""
    superseded = sorted((row for row in rows if row_state(row) == "superseded"),
                        key=lambda row: (row["expires_at"], row["pair_hash"]))
    return superseded[:max(0, len(superseded) - MAX_LIVE_PAIRINGS)]


def claim_target(rows_by_hash: dict[str, dict], code: str, now: float) -> tuple[dict | None, list[dict]]:
    """The waiting row a typed code claims, and the rotated-out rows it passed through.

    Returns (None, []) when no live code matches, and raises PairingRotated
    when the code was rotated out but its successor is no longer waiting.
    """
    match = next((row for row in rows_by_hash.values() if row["code"] == code and row["expires_at"] > now
                  and row_state(row) in ("pending", "superseded")), None)
    passed: list[dict] = []
    while match is not None and row_state(match) == "superseded" and len(passed) < 5:
        passed.append(match)
        match = rows_by_hash.get(match.get("successor") or "")
    if not passed:
        return match, passed
    if match is None or pairing_state(match, now) != "pending":
        raise PairingRotated()
    return match, passed


class PairingReplaced(Exception):
    """A rotation found its old code already claimed; the old code is kept."""


class PairingRotated(Exception):
    """A code was entered during its rotation grace, but its successor is no longer waiting."""


def new_device(device: dict | Callable[[], dict]) -> dict:
    """The device record to register; a callable is only invoked when needed."""
    return device() if callable(device) else device


def unused_code(taken: set[str], make_code: Callable[[], str]) -> str:
    for _ in range(200):
        code = make_code()
        if code not in taken:
            return code
    raise PairingLimit("No pairing code is free")


def encode(payload: dict) -> str:
    return json.dumps(payload, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


def edited_recipe_session(payload: dict, recipe: dict) -> dict:
    """Preserve saved cooking instructions/timers when library content changes."""
    payload = deepcopy(payload)
    progress = payload["recipes"].get(recipe["id"])
    step_count = len(recipe["steps"])
    if progress:
        if progress.get("cook"):
            step_count = len(progress["cook"]["steps"])
        progress["stepIndex"] = min(progress["stepIndex"], step_count - 1)
        progress["completed"] = [index for index in progress["completed"] if index < step_count]
        progress["checkedIngredients"] = [index for index in progress.get("checkedIngredients", [])
                                           if index < len(recipe["ingredients"])]
        # Shop & prep ticks name the library recipe's steps; drop any beyond it.
        if progress.get("prepChecked") is not None:
            progress["prepChecked"] = [key for key in progress["prepChecked"]
                                       if key[0] != "s" or int(key[1:]) < len(recipe["steps"])]
    payload["timers"] = [timer for timer in payload["timers"]
                         if timer["recipeId"] != recipe["id"] or timer["stepIndex"] < step_count]
    payload["revision"] += 1
    # A new catalogue version (the revision that changed it) tells phones to
    # re-read the recipe list; session saves keep it (keep_recipes_version).
    payload["recipesVersion"] = str(payload["revision"])
    return payload


def keep_recipes_version(result: dict, current: dict) -> dict:
    """A session save never sets the catalogue version; the stored one wins."""
    result = dict(result)
    result.pop("recipesVersion", None)
    if current.get("recipesVersion") is not None:
        result["recipesVersion"] = current["recipesVersion"]
    return result


@contextmanager
def sqlite_connection(db_path: Path):
    connection = sqlite3.connect(db_path, timeout=10)
    connection.row_factory = sqlite3.Row
    connection.execute("PRAGMA busy_timeout=10000")
    try:
        with connection:
            yield connection
    finally:
        connection.close()


class SQLiteStore:
    kind = "sqlite"

    def __init__(self, path: Path):
        self.path = path

    def initialise(self, recipes: list[dict], initial_session: dict) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with sqlite_connection(self.path) as connection:
            # SQLite's journal-mode switch can fail immediately despite the busy
            # timeout when two fresh local workers start together.
            deadline = time.monotonic() + 10
            while True:
                try:
                    connection.execute("PRAGMA journal_mode=WAL")
                    break
                except sqlite3.OperationalError as exc:
                    if "locked" not in str(exc).lower() or time.monotonic() >= deadline:
                        raise
                    time.sleep(0.02)
            connection.execute("CREATE TABLE IF NOT EXISTS recipes (id TEXT PRIMARY KEY, payload TEXT NOT NULL, created_at REAL NOT NULL)")
            connection.execute("CREATE TABLE IF NOT EXISTS session (id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL, payload TEXT NOT NULL)")
            connection.execute("INSERT OR IGNORE INTO session VALUES (1, 0, ?)", (encode(initial_session),))
            for recipe in recipes:
                connection.execute("INSERT OR IGNORE INTO recipes VALUES (?, ?, ?)", (recipe["id"], encode(recipe), time.time()))
            connection.execute("CREATE TABLE IF NOT EXISTS pairings (pair_hash TEXT PRIMARY KEY, code TEXT NOT NULL, expires_at REAL NOT NULL, claimed INTEGER NOT NULL DEFAULT 0, created_at REAL NOT NULL)")
            # Approval on the glasses: additive columns, so an existing kitchen keeps its rows.
            columns = {row["name"] for row in connection.execute("PRAGMA table_info(pairings)")}
            for name, declaration in (("state", "TEXT NOT NULL DEFAULT 'pending'"), ("claim_hash", "TEXT"), ("label", "TEXT"), ("successor", "TEXT")):
                if name not in columns:
                    connection.execute(f"ALTER TABLE pairings ADD COLUMN {name} {declaration}")
            connection.execute("UPDATE pairings SET state='claimed' WHERE claimed=1 AND state='pending'")
            connection.execute("CREATE TABLE IF NOT EXISTS devices (token_hash TEXT PRIMARY KEY, label TEXT NOT NULL, created_at REAL NOT NULL, last_seen REAL NOT NULL)")

    @staticmethod
    def _recipe(connection, recipe_id):
        row = connection.execute("SELECT payload FROM recipes WHERE id=?", (recipe_id,)).fetchone()
        if row is None:
            raise RecipeNotFound(recipe_id)
        return json.loads(row["payload"])

    @staticmethod
    def _session(connection):
        row = connection.execute("SELECT revision, payload FROM session WHERE id=1").fetchone()
        payload = json.loads(row["payload"])
        payload["revision"] = row["revision"]
        return payload

    def get_recipe(self, recipe_id: str) -> dict:
        with sqlite_connection(self.path) as connection:
            return self._recipe(connection, recipe_id)

    def list_recipes(self) -> list[dict]:
        with sqlite_connection(self.path) as connection:
            return [json.loads(row["payload"]) for row in
                    connection.execute("SELECT payload FROM recipes ORDER BY created_at, id")]

    def read_session(self) -> dict:
        with sqlite_connection(self.path) as connection:
            return self._session(connection)

    def save_recipe(self, recipe: dict, *, require_existing: bool = False) -> dict:
        with sqlite_connection(self.path) as connection:
            connection.execute("BEGIN IMMEDIATE")
            if require_existing:
                self._recipe(connection, recipe["id"])
            payload = edited_recipe_session(self._session(connection), recipe)
            connection.execute("INSERT INTO recipes VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload",
                               (recipe["id"], encode(recipe), time.time()))
            connection.execute("UPDATE session SET revision=?, payload=? WHERE id=1", (payload["revision"], encode(payload)))
        return deepcopy(recipe)

    def save_session(self, payload: dict, recipe_ids: set[str], validate: Callable) -> dict:
        with sqlite_connection(self.path) as connection:
            connection.execute("BEGIN IMMEDIATE")
            known = {key: self._recipe(connection, key) for key in recipe_ids}
            validate(payload, known)
            current = self._session(connection)
            if current["revision"] != payload["revision"]:
                raise RevisionConflict(current)
            result = keep_recipes_version(dict(payload, revision=current["revision"] + 1), current)
            connection.execute("UPDATE session SET revision=?, payload=? WHERE id=1", (result["revision"], encode(result)))
        return result

    # ---- glasses pairing ----
    @staticmethod
    def _pairing_row(row) -> dict | None:
        if row is None:
            return None
        return {"pair_hash": row["pair_hash"], "code": row["code"], "expires_at": row["expires_at"],
                "claimed": bool(row["claimed"]), "created_at": row["created_at"], "state": row["state"],
                "claim_hash": row["claim_hash"], "label": row["label"], "successor": row["successor"]}

    def _pairing(self, connection, pair_hash: str) -> dict | None:
        return self._pairing_row(connection.execute("SELECT * FROM pairings WHERE pair_hash=?", (pair_hash,)).fetchone())

    @staticmethod
    def _set_state(connection, pair_hash: str, state: str, expires_at: float) -> None:
        connection.execute("UPDATE pairings SET state=?, claimed=?, expires_at=? WHERE pair_hash=?",
                           (state, int(state not in ("pending", "superseded")), expires_at, pair_hash))

    def create_pairing(self, pair_hash: str, now: float, make_code: Callable[[], str], replaces: str | None = None) -> dict:
        """A new pending code. `replaces` (a rotation) retires that pending code in the same transaction.

        The old code becomes superseded for ROTATION_GRACE_SECONDS, pointing at
        the new one. A rotation whose old code has meanwhile been claimed keeps
        it and raises PairingReplaced: the glasses are about to show the approval.
        """
        with sqlite_connection(self.path) as connection:
            connection.execute("BEGIN IMMEDIATE")
            if replaces is not None:
                old = self._pairing(connection, replaces)
                old_state = pairing_state(old, now)
                if old_state not in ("pending", "expired", "superseded"):
                    raise PairingReplaced(old_state)
                if old_state == "pending":
                    connection.execute("UPDATE pairings SET state='superseded', claimed=0, successor=?, expires_at=? WHERE pair_hash=?",
                                       (pair_hash, min(old["expires_at"], now + ROTATION_GRACE_SECONDS), replaces))
                elif old_state == "expired":
                    connection.execute("DELETE FROM pairings WHERE pair_hash=?", (replaces,))
            connection.execute("DELETE FROM pairings WHERE expires_at<=?", (now,))
            rows = [self._pairing_row(row) for row in connection.execute("SELECT * FROM pairings")]
            excess = pool_full(rows)
            if excess:
                gone = evictable(rows, excess)
                if len(gone) < excess:
                    raise PairingLimit("Too many pairing codes are waiting")
                connection.executemany("DELETE FROM pairings WHERE pair_hash=?", [(row["pair_hash"],) for row in gone])
            connection.executemany("DELETE FROM pairings WHERE pair_hash=?", [(row["pair_hash"],) for row in stale_superseded(rows)])
            taken = {row["code"] for row in connection.execute("SELECT code FROM pairings")}
            code = unused_code(taken, make_code)
            expires_at = now + PAIRING_SECONDS
            connection.execute("INSERT INTO pairings (pair_hash, code, expires_at, claimed, created_at, state) VALUES (?, ?, ?, 0, ?, 'pending')",
                               (pair_hash, code, expires_at, now))
        return {"code": code, "expires_at": expires_at}

    def pairing_status(self, pair_hash: str, now: float) -> dict:
        """What the glasses see (see glasses_view). A plain read, never a write lock."""
        with sqlite_connection(self.path) as connection:
            row = self._pairing(connection, pair_hash)
        return glasses_view(row, now)

    def claim_pairing(self, code: str, now: float, claim_hash: str = "", label: str = "") -> bool:
        """Claim a waiting code (or, in its rotation grace, the code that replaced it)."""
        with sqlite_connection(self.path) as connection:
            connection.execute("BEGIN IMMEDIATE")
            rows = {row["pair_hash"]: row for row in map(self._pairing_row, connection.execute(
                "SELECT * FROM pairings WHERE expires_at>?", (now,)))}
            row, passed = claim_target(rows, code, now)
            if row is None:
                return False
            # Claimed codes not yet approved become devices later; count them too.
            devices = connection.execute("SELECT COUNT(*) FROM devices").fetchone()[0]
            collecting = connection.execute("SELECT COUNT(*) FROM pairings WHERE state='claimed' AND expires_at>?", (now,)).fetchone()[0]
            if devices + collecting >= MAX_DEVICES:
                raise PairingLimit("Too many paired devices")
            connection.execute("UPDATE pairings SET state='claimed', claimed=1, claim_hash=?, label=?, expires_at=? WHERE pair_hash=?",
                               (claim_hash or None, label, now + CLAIM_COLLECT_SECONDS, row["pair_hash"]))
            # A rotated-out code is used up once it has been entered.
            connection.executemany("DELETE FROM pairings WHERE pair_hash=?", [(old["pair_hash"],) for old in passed])
        return True

    def approve_pairing(self, pair_hash: str, now: float, device: dict | Callable[[], dict]) -> dict:
        """The glasses approve a claimed code: register `device` once and return paired."""
        with sqlite_connection(self.path) as connection:
            connection.execute("BEGIN IMMEDIATE")
            row = self._pairing(connection, pair_hash)
            state = pairing_state(row, now)
            if state != "claimed":
                # Only a claimed code can be decided, once; report no transition.
                return {"state": "refused", "was": state}
            record = new_device(device)
            connection.execute("INSERT INTO devices VALUES (?, ?, ?, ?)", (record["token_hash"], record["label"], now, now))
            self._set_state(connection, pair_hash, "paired", now + CLAIM_COLLECT_SECONDS)
        return {"state": "paired"}

    def decline_pairing(self, pair_hash: str, now: float) -> dict:
        with sqlite_connection(self.path) as connection:
            connection.execute("BEGIN IMMEDIATE")
            row = self._pairing(connection, pair_hash)
            state = pairing_state(row, now)
            if state != "claimed":
                # Only a claimed code can be decided, once; report no transition.
                return {"state": "refused", "was": state}
            self._set_state(connection, pair_hash, "declined", now + CLAIM_COLLECT_SECONDS)
        return {"state": "declined"}

    def claim_status(self, claim_hash: str, now: float) -> str:
        with sqlite_connection(self.path) as connection:
            row = self._pairing_row(connection.execute("SELECT * FROM pairings WHERE claim_hash=?", (claim_hash,)).fetchone())
        return claim_outcome(row, now)

    def cancel_claim(self, claim_hash: str, now: float) -> str:
        """The phone withdraws its claim: a waiting claim becomes cancelled, so it can no longer be approved."""
        with sqlite_connection(self.path) as connection:
            connection.execute("BEGIN IMMEDIATE")
            row = self._pairing_row(connection.execute("SELECT * FROM pairings WHERE claim_hash=?", (claim_hash,)).fetchone())
            if pairing_state(row, now) != "claimed":
                return claim_outcome(row, now)
            self._set_state(connection, row["pair_hash"], "cancelled", now + CLAIM_COLLECT_SECONDS)
        return "cancelled"

    def cancel_pairing(self, pair_hash: str, now: float) -> None:
        """The glasses stop showing a waiting code: it is dead at once."""
        with sqlite_connection(self.path) as connection:
            connection.execute("BEGIN IMMEDIATE")
            connection.execute("DELETE FROM pairings WHERE pair_hash=? AND state='pending'", (pair_hash,))

    def get_device(self, token_hash: str) -> dict | None:
        with sqlite_connection(self.path) as connection:
            row = connection.execute("SELECT * FROM devices WHERE token_hash=?", (token_hash,)).fetchone()
        return None if row is None else {"token_hash": row["token_hash"], "label": row["label"],
                                         "created_at": row["created_at"], "last_seen": row["last_seen"]}

    def touch_device(self, token_hash: str, now: float) -> None:
        with sqlite_connection(self.path) as connection:
            connection.execute("UPDATE devices SET last_seen=? WHERE token_hash=?", (now, token_hash))

    def list_devices(self) -> list[dict]:
        with sqlite_connection(self.path) as connection:
            return [{"label": row["label"], "created_at": row["created_at"], "last_seen": row["last_seen"]}
                    for row in connection.execute("SELECT * FROM devices ORDER BY created_at")]

    def forget_devices(self) -> int:
        with sqlite_connection(self.path) as connection:
            connection.execute("BEGIN IMMEDIATE")
            count = connection.execute("SELECT COUNT(*) FROM devices").fetchone()[0]
            connection.execute("DELETE FROM devices")
            # A claimed-but-uncollected code would otherwise become a device later.
            connection.execute("DELETE FROM pairings")
        return count


class FirestoreStore:
    kind = "firestore"

    def __init__(self, *, project: str | None = None, namespace: str = "mise", database: str = "(default)",
                 client=None, transaction_runner=None):
        if not re.fullmatch(r"[A-Za-z0-9_-]{1,80}", namespace):
            raise ValueError("MISE_FIRESTORE_NAMESPACE must be 1–80 letters, digits, underscores or hyphens")
        # Import only when selected; local SQLite does not require cloud credentials.
        from google.cloud import firestore
        self.client = client if client is not None else firestore.Client(project=project, database=database)
        self._transactional = transaction_runner or firestore.transactional
        root = self.client.collection("mise_apps").document(namespace)
        self.recipes = root.collection("recipes")
        self.session = root.collection("state").document("session")
        # Document IDs are SHA-256 hex digests, never the secrets themselves.
        self.pairings = root.collection("pairings")
        self.devices = root.collection("devices")

    def _run(self, callback):
        return self._transactional(callback)(self.client.transaction())

    def _recipe_ref(self, recipe_id: str):
        # Public recipe IDs can include slashes or Unicode; never treat them as paths.
        return self.recipes.document(hashlib.sha256(recipe_id.encode()).hexdigest())

    @staticmethod
    def _document(payload: dict, **metadata) -> dict:
        serialized = encode(payload)
        # Stay below Firestore's 1 MiB document ceiling, allowing metadata overhead.
        if len(serialized.encode()) > 900_000:
            raise PayloadTooLarge("The saved recipe or kitchen exceeds Firestore's document limit")
        return {"payload": serialized, **metadata}

    @staticmethod
    def _session(snapshot) -> dict:
        if not snapshot.exists:
            raise RuntimeError("Mise storage has not been initialised")
        data = snapshot.to_dict()
        return dict(json.loads(data["payload"]), revision=data["revision"])

    def initialise(self, recipes: list[dict], initial_session: dict) -> None:
        # Small, insert-only transactions make interrupted startup safely resumable.
        # Existing sessions and edited library content are never reset by deployment.
        def create_session(transaction):
            if not self.session.get(transaction=transaction).exists:
                transaction.create(self.session, self._document(initial_session, revision=0))
        self._run(create_session)
        for recipe in recipes:
            reference = self._recipe_ref(recipe["id"])

            def seed_recipe(transaction):
                if not reference.get(transaction=transaction).exists:
                    transaction.create(reference, self._document(recipe, created_at=time.time(), recipe_id=recipe["id"]))
            self._run(seed_recipe)

    def get_recipe(self, recipe_id: str) -> dict:
        snapshot = self._recipe_ref(recipe_id).get()
        if not snapshot.exists:
            raise RecipeNotFound(recipe_id)
        return json.loads(snapshot.to_dict()["payload"])

    def list_recipes(self) -> list[dict]:
        # Sorting this pilot-sized catalogue locally avoids a composite-index setup.
        rows = [snapshot.to_dict() for snapshot in self.recipes.stream()]
        rows.sort(key=lambda row: (row["created_at"], row["recipe_id"]))
        return [json.loads(row["payload"]) for row in rows]

    def read_session(self) -> dict:
        return self._session(self.session.get())

    def save_recipe(self, recipe: dict, *, require_existing: bool = False) -> dict:
        reference = self._recipe_ref(recipe["id"])

        def commit(transaction):
            existing = reference.get(transaction=transaction)
            if require_existing and not existing.exists:
                raise RecipeNotFound(recipe["id"])
            current = self._session(self.session.get(transaction=transaction))
            updated = edited_recipe_session(current, recipe)
            created_at = existing.to_dict()["created_at"] if existing.exists else time.time()
            transaction.set(reference, self._document(recipe, created_at=created_at, recipe_id=recipe["id"]))
            transaction.set(self.session, self._document(updated, revision=updated["revision"]))
            return deepcopy(recipe)
        return self._run(commit)

    def save_session(self, payload: dict, recipe_ids: set[str], validate: Callable) -> dict:
        def commit(transaction):
            known = {}
            for recipe_id in sorted(recipe_ids):
                snapshot = self._recipe_ref(recipe_id).get(transaction=transaction)
                if not snapshot.exists:
                    raise RecipeNotFound(recipe_id)
                known[recipe_id] = json.loads(snapshot.to_dict()["payload"])
            validate(payload, known)
            current = self._session(self.session.get(transaction=transaction))
            if current["revision"] != payload["revision"]:
                raise RevisionConflict(current)
            result = keep_recipes_version(dict(payload, revision=current["revision"] + 1), current)
            transaction.set(self.session, self._document(result, revision=result["revision"]))
            return result
        return self._run(commit)

    # ---- glasses pairing ----
    def _live_pairings(self, transaction, now: float):
        live, expired = [], []
        for snapshot in self.pairings.stream(transaction=transaction):
            data = snapshot.to_dict()
            (live if data["expires_at"] > now else expired).append(data)
        return live, expired

    def create_pairing(self, pair_hash: str, now: float, make_code: Callable[[], str], replaces: str | None = None) -> dict:
        def commit(transaction):
            retired = None
            if replaces is not None:
                old = self.pairings.document(replaces).get(transaction=transaction)
                old_row = old.to_dict() if old.exists else None
                old_state = pairing_state(old_row, now)
                if old_state not in ("pending", "expired", "superseded"):
                    raise PairingReplaced(old_state)
                if old_state == "pending":
                    retired = dict(old_row, state="superseded", claimed=False, successor=pair_hash,
                                   expires_at=min(old_row["expires_at"], now + ROTATION_GRACE_SECONDS))
            live, expired = self._live_pairings(transaction, now)
            if retired is not None:
                live = [retired if row["pair_hash"] == replaces else row for row in live]
            excess = pool_full(live)
            if excess:
                gone = evictable(live, excess)
                if len(gone) < excess:
                    raise PairingLimit("Too many pairing codes are waiting")
                expired += gone
            expired += stale_superseded(live)
            gone_hashes = {row["pair_hash"] for row in expired}
            live = [row for row in live if row["pair_hash"] not in gone_hashes]
            code = unused_code({row["code"] for row in live}, make_code)
            for row in expired:
                transaction.delete(self.pairings.document(row["pair_hash"]))
            if retired is not None and replaces not in gone_hashes:
                transaction.set(self.pairings.document(replaces), retired)
            expires_at = now + PAIRING_SECONDS
            transaction.set(self.pairings.document(pair_hash), {
                "pair_hash": pair_hash, "code": code, "expires_at": expires_at, "claimed": False, "created_at": now,
                "state": "pending", "claim_hash": None, "label": None, "successor": None})
            return {"code": code, "expires_at": expires_at}
        return self._run(commit)

    def pairing_status(self, pair_hash: str, now: float) -> dict:
        # One read and no transaction; expired documents are cleared by create_pairing.
        snapshot = self.pairings.document(pair_hash).get()
        return glasses_view(snapshot.to_dict() if snapshot.exists else None, now)

    def claim_pairing(self, code: str, now: float, claim_hash: str = "", label: str = "") -> bool:
        def commit(transaction):
            live, _ = self._live_pairings(transaction, now)
            match, passed = claim_target({row["pair_hash"]: row for row in live}, code, now)
            if match is None:
                return False
            # Claimed codes not yet approved become devices later; count them too.
            collecting = sum(1 for row in live if row_state(row) == "claimed")
            if len(list(self.devices.stream(transaction=transaction))) + collecting >= MAX_DEVICES:
                raise PairingLimit("Too many paired devices")
            transaction.set(self.pairings.document(match["pair_hash"]), dict(
                match, state="claimed", claimed=True, claim_hash=claim_hash or None, label=label,
                expires_at=now + CLAIM_COLLECT_SECONDS))
            # A rotated-out code is used up once it has been entered.
            for old in passed:
                transaction.delete(self.pairings.document(old["pair_hash"]))
            return True
        return self._run(commit)

    def _decide(self, pair_hash: str, now: float, decision: str, device=None) -> dict:
        reference = self.pairings.document(pair_hash)

        def commit(transaction):
            current = reference.get(transaction=transaction)
            row = current.to_dict() if current.exists else None
            state = pairing_state(row, now)
            if state != "claimed":
                # Only a claimed code can be decided, once; report no transition.
                return {"state": "refused", "was": state}
            if decision == "paired":
                record = new_device(device)
                transaction.set(self.devices.document(record["token_hash"]), {
                    "token_hash": record["token_hash"], "label": record["label"], "created_at": now, "last_seen": now})
            transaction.set(reference, dict(row, state=decision, claimed=True, expires_at=now + CLAIM_COLLECT_SECONDS))
            return {"state": decision}
        return self._run(commit)

    def approve_pairing(self, pair_hash: str, now: float, device: dict | Callable[[], dict]) -> dict:
        return self._decide(pair_hash, now, "paired", device)

    def decline_pairing(self, pair_hash: str, now: float) -> dict:
        return self._decide(pair_hash, now, "declined")

    def claim_status(self, claim_hash: str, now: float) -> str:
        # The pool is small (at most MAX_LIVE_PAIRINGS rows), so no index is needed.
        row = next((snapshot.to_dict() for snapshot in self.pairings.stream()
                    if snapshot.to_dict().get("claim_hash") == claim_hash), None)
        return claim_outcome(row, now)

    def cancel_claim(self, claim_hash: str, now: float) -> str:
        def commit(transaction):
            row = next((snapshot.to_dict() for snapshot in self.pairings.stream(transaction=transaction)
                        if snapshot.to_dict().get("claim_hash") == claim_hash), None)
            if pairing_state(row, now) != "claimed":
                return claim_outcome(row, now)
            transaction.set(self.pairings.document(row["pair_hash"]), dict(
                row, state="cancelled", claimed=True, expires_at=now + CLAIM_COLLECT_SECONDS))
            return "cancelled"
        return self._run(commit)

    def cancel_pairing(self, pair_hash: str, now: float) -> None:
        reference = self.pairings.document(pair_hash)

        def commit(transaction):
            current = reference.get(transaction=transaction)
            if current.exists and row_state(current.to_dict()) == "pending":
                transaction.delete(reference)
        self._run(commit)

    def get_device(self, token_hash: str) -> dict | None:
        snapshot = self.devices.document(token_hash).get()
        return snapshot.to_dict() if snapshot.exists else None

    def touch_device(self, token_hash: str, now: float) -> None:
        reference = self.devices.document(token_hash)

        def commit(transaction):
            snapshot = reference.get(transaction=transaction)
            # A device forgotten meanwhile must not be recreated by a late touch.
            if snapshot.exists:
                transaction.set(reference, dict(snapshot.to_dict(), last_seen=now))
        self._run(commit)

    def list_devices(self) -> list[dict]:
        rows = [snapshot.to_dict() for snapshot in self.devices.stream()]
        rows.sort(key=lambda row: row["created_at"])
        return [{"label": row["label"], "created_at": row["created_at"], "last_seen": row["last_seen"]} for row in rows]

    def forget_devices(self) -> int:
        def commit(transaction):
            devices = list(self.devices.stream(transaction=transaction))
            pairings = list(self.pairings.stream(transaction=transaction))
            for snapshot in devices:
                transaction.delete(self.devices.document(snapshot.to_dict()["token_hash"]))
            for snapshot in pairings:
                transaction.delete(self.pairings.document(snapshot.to_dict()["pair_hash"]))
            return len(devices)
        return self._run(commit)
