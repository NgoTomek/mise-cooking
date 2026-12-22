"""Mise: local recipe library and durable cooking-session API."""

from __future__ import annotations

import hashlib
import hmac
import ipaddress
import json
import math
import os
import re
import secrets
import threading
import time
from collections import deque
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Annotated, Any, Literal
from urllib.parse import urlsplit

from fastapi import Depends, FastAPI, Header, HTTPException, Path as PathParam, Query, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from starlette.middleware.gzip import GZipMiddleware
from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator, model_serializer, model_validator

import integrations
import glasses_connect
import persistence

BASE_DIR = Path(__file__).resolve().parent


class StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)


class StepVideo(StrictModel):
    url: str = Field(min_length=1, max_length=4096)
    sourceUrl: str = Field(min_length=1, max_length=4096)
    posterUrl: str | None = Field(default=None, min_length=1, max_length=4096)
    credit: str = Field(default="", max_length=300)
    caption: str = Field(default="", max_length=300)
    startSeconds: float = Field(default=0, ge=0, le=86400)
    endSeconds: float | None = Field(default=None, ge=0, le=86400)

    @field_validator("url", "sourceUrl", "posterUrl")
    @classmethod
    def absolute_https_url(cls, value: str | None) -> str | None:
        # The server stores references only; it never retrieves or proxies media.
        # Reject URL forms whose browser interpretation could differ from parsing.
        if value is None:
            return None
        if any(character.isspace() or ord(character) < 32 for character in value) or "\\" in value:
            raise ValueError("Use an absolute HTTPS URL without whitespace or backslashes")
        try:
            parsed = urlsplit(value)
            valid = parsed.scheme == "https" and bool(parsed.hostname) and parsed.username is None and parsed.password is None
            if parsed.port is not None and not 1 <= parsed.port <= 65535:
                valid = False
        except ValueError as exc:
            raise ValueError("Use a valid absolute HTTPS URL") from exc
        if not valid:
            raise ValueError("Use an absolute HTTPS URL without embedded credentials")
        return value

    @model_validator(mode="after")
    def segment_has_positive_length(self):
        if self.endSeconds is not None and self.endSeconds <= self.startSeconds:
            raise ValueError("The video segment must end after it starts")
        return self


StepReference = Annotated[int, Field(strict=True, ge=0, le=199)]


class FlowStep(StrictModel):
    background: bool = False
    dependsOn: list[StepReference] = Field(default_factory=list, max_length=200)
    afterStart: list[StepReference] = Field(default_factory=list, max_length=200)
    runningLabel: str | None = Field(default=None, max_length=150)
    completionLabel: str | None = Field(default=None, max_length=150)
    startLabel: str | None = Field(default=None, min_length=1, max_length=150)
    handoffTo: StepReference | None = None

    @field_validator("startLabel")
    @classmethod
    def start_label_describes_action(cls, value: str | None) -> str | None:
        if value is not None and not value.strip():
            raise ValueError("A start label must describe the confirmed action")
        return value


def validate_cooking_graph(steps) -> None:
    """Only explicitly authored flow-v2 recipes may run steps concurrently."""
    handoff_targets = set()
    for index, step in enumerate(steps):
        for references in (step.dependsOn, step.afterStart):
            if len(set(references)) != len(references) or any(
                reference >= len(steps) or reference == index for reference in references
            ):
                raise ValueError("Cooking dependencies must reference distinct other steps")
        if step.background and not (step.checkpoint or "").strip():
            raise ValueError("A background cooking step needs a readiness checkpoint")
        if step.handoffTo is not None:
            target = steps[step.handoffTo] if step.handoffTo < len(steps) else None
            duration = getattr(step, "timerSeconds", getattr(step, "plannedSeconds", None))
            if (target is None or step.handoffTo == index or not step.background or duration is None
                    or index not in target.dependsOn or not target.startLabel
                    or step.handoffTo in handoff_targets):
                raise ValueError("A timed handoff needs a timed background source and a distinct dependent target with a start label")
            handoff_targets.add(step.handoffTo)
    visiting, visited = set(), set()

    def visit(index):
        if index in visiting:
            raise ValueError("Cooking dependencies cannot contain a cycle")
        if index in visited:
            return
        visiting.add(index)
        for reference in steps[index].dependsOn + steps[index].afterStart:
            visit(reference)
        visiting.remove(index)
        visited.add(index)

    for index in range(len(steps)):
        visit(index)


class Step(FlowStep):
    text: str = Field(min_length=1, max_length=6000)
    ingredients: list[str] = Field(default_factory=list, max_length=200)
    timerSeconds: int | None = Field(default=None, gt=0, le=86400)
    timerLabel: str = Field(default="Check step", max_length=100)
    phase: str = Field(default="cook", max_length=50)
    sourceStepId: str | None = Field(default=None, max_length=200)
    video: StepVideo | None = None
    checkpoint: str | None = Field(default=None, max_length=1000)


class Recipe(StrictModel):
    id: str = Field(min_length=1, max_length=200)
    title: str = Field(min_length=1, max_length=300)
    description: str = Field(default="", max_length=3000)
    servings: str = Field(default="", max_length=100)
    sourceUrl: str = Field(default="", max_length=4096)
    ingredients: list[str] = Field(default_factory=list, max_length=200)
    steps: list[Step] = Field(min_length=1, max_length=200)
    tags: list[str] = Field(default_factory=list, max_length=20)
    totalMinutes: int | None = Field(default=None, gt=0, le=10080)
    flowVersion: Literal[1, 2] = 1

    @model_validator(mode="after")
    def authored_flow_is_valid(self):
        if self.flowVersion == 2:
            validate_cooking_graph(self.steps)
        elif any(step.handoffTo is not None for step in self.steps):
            raise ValueError("Timed handoffs need an authored parallel cooking flow")
        return self

    @field_validator("servings", mode="before")
    @classmethod
    def servings_as_text(cls, value: Any) -> str:
        return "" if value is None else str(value)

    @field_validator("sourceUrl")
    @classmethod
    def source_is_link(cls, value: str) -> str:
        if value and not value.startswith(("https://", "http://")):
            return ""
        return value


Milliseconds = Annotated[float, Field(ge=0, le=4102444800000)]


class CookStep(FlowStep):
    index: int = Field(ge=0, le=199)
    text: str = Field(min_length=1, max_length=6000)
    label: str = Field(max_length=150)
    plannedSeconds: float | None = Field(default=None, gt=0, le=86400)
    startedAt: Milliseconds | None = None
    completedAt: Milliseconds | None = None
    ingredients: list[str] = Field(default_factory=list, max_length=200)
    video: StepVideo | None = None
    checkpoint: str | None = Field(default=None, max_length=1000)

    @model_validator(mode="after")
    def completion_follows_start(self):
        if self.completedAt is not None and (
            self.startedAt is None or self.completedAt < self.startedAt
        ):
            raise ValueError("A completed cooking step must follow its start")
        return self


class Cook(StrictModel):
    """A stable snapshot; legacy attempts remain sequential after recipe edits."""

    id: str = Field(min_length=1, max_length=200)
    startedAt: Milliseconds
    finishedAt: Milliseconds | None = None
    steps: list[CookStep] = Field(min_length=1, max_length=200)
    flowVersion: Literal[1, 2] = 1
    # Optional: the servings chosen on the phone for this cook and the recipe's
    # own count. Amounts are scaled for display; timers never change. Cooks
    # saved without them stay without them (omitted when absent, below).
    servings: int | None = Field(default=None, ge=1, le=12, strict=True)
    baseServings: int | None = Field(default=None, ge=1, le=12, strict=True)
    # Optional: when Start on glasses replaced this cook with another recipe's,
    # or the phone discarded it. The cook stays saved but is no longer in
    # progress. Absent on every other cook (omitted below), so older sessions
    # and the glasses are unaffected.
    abandonedAt: Milliseconds | None = None
    # Optional: when the latest undo happened. An undo clears a timestamp, so
    # this keeps it counting as activity for the session timeout (web/guided.js
    # cookStale: a cook untouched for 4 hours has ended). Absent until an undo.
    undoneAt: Milliseconds | None = None

    @model_validator(mode="after")
    def servings_come_in_pairs(self):
        if (self.servings is None) != (self.baseServings is None):
            raise ValueError("A cook's servings and base servings are saved together")
        return self

    @model_validator(mode="after")
    def abandoned_after_start(self):
        if self.abandonedAt is not None and self.abandonedAt < self.startedAt:
            raise ValueError("A cook cannot be set aside before it started")
        if self.undoneAt is not None and self.undoneAt < self.startedAt:
            raise ValueError("A cook cannot be undone before it started")
        return self

    @model_serializer(mode="wrap")
    def omit_absent_servings(self, handler):
        data = handler(self)
        if self.servings is None:
            data.pop("servings", None)
            data.pop("baseServings", None)
        if self.abandonedAt is None:
            data.pop("abandonedAt", None)
        if self.undoneAt is None:
            data.pop("undoneAt", None)
        return data

    @model_validator(mode="after")
    def valid_flow_timestamps(self):
        if any(step.index != index for index, step in enumerate(self.steps)):
            raise ValueError("Cooking steps must have consecutive ordered indices")
        if self.flowVersion == 2:
            validate_cooking_graph(self.steps)
            for step in self.steps:
                if step.startedAt is None:
                    continue
                if step.startedAt < self.startedAt:
                    raise ValueError("A cooking step cannot start before the cook")
                for references, field in ((step.dependsOn, "completedAt"), (step.afterStart, "startedAt")):
                    for reference in references:
                        confirmed_at = getattr(self.steps[reference], field)
                        if confirmed_at is None or step.startedAt < confirmed_at:
                            raise ValueError("A cooking step must wait for its required checkpoints")
            # Foreground work is one action at a time, including in historical
            # snapshots. A background simmer may overlap any of those actions.
            foreground = sorted((step for step in self.steps if not step.background and step.startedAt is not None),
                                key=lambda step: (step.startedAt, step.completedAt if step.completedAt is not None else float("inf")))
            for previous, current in zip(foreground, foreground[1:]):
                if previous.completedAt is None or current.startedAt < previous.completedAt:
                    raise ValueError("Finish the active preparation step before starting another")
        else:
            if any(step.handoffTo is not None for step in self.steps):
                raise ValueError("Timed handoffs need an authored parallel cooking flow")
            self.validate_sequential_timestamps()
        if self.finishedAt is not None and (
            any(step.completedAt is None for step in self.steps)
            or self.finishedAt < max(step.completedAt for step in self.steps)
        ):
            raise ValueError("A cook can finish only after every step is complete")
        return self

    def validate_sequential_timestamps(self):
        previous_completion = self.startedAt
        for step in self.steps:
            if step.startedAt is not None and (
                previous_completion is None or step.startedAt < previous_completion
            ):
                raise ValueError("A cooking step must start after the previous step finishes")
            previous_completion = step.completedAt


PREP_KEY = re.compile(r"^[sd]\d{1,3}$")


class Progress(StrictModel):
    stepIndex: int = Field(default=0, ge=0, le=199)
    completed: list[int] = Field(default_factory=list, max_length=200)
    checkedIngredients: list[int] = Field(default_factory=list, max_length=200)
    cook: Cook | None = None
    # Shop & prep ticks on the phone ("s3": step 3, "d1": description sentence
    # 1). Planning only; never part of a cook. Absent unless something was ticked.
    prepChecked: list[str] | None = Field(default=None, max_length=60)

    @field_validator("prepChecked")
    @classmethod
    def prep_keys(cls, value: list[str] | None) -> list[str] | None:
        if value is None:
            return None
        if any(not isinstance(key, str) or not PREP_KEY.fullmatch(key) for key in value):
            raise ValueError("A preparation tick is invalid")
        return list(dict.fromkeys(value))

    @model_serializer(mode="wrap")
    def omit_absent_prep(self, handler):
        data = handler(self)
        if self.prepChecked is None:
            data.pop("prepChecked", None)
        return data

    @field_validator("completed", "checkedIngredients")
    @classmethod
    def completed_indices(cls, value: list[int]) -> list[int]:
        if any(index < 0 or index > 199 for index in value):
            raise ValueError("Completed step index is invalid")
        return sorted(set(value))


class Timer(StrictModel):
    id: str = Field(min_length=1, max_length=200)
    recipeId: str = Field(min_length=1, max_length=200)
    stepIndex: int = Field(ge=0, le=199)
    label: str = Field(min_length=1, max_length=150)
    deadline: float = Field(ge=0, le=4102444800000)
    status: Literal["running", "due", "dismissed"]


class Session(StrictModel):
    revision: int = Field(default=0, ge=0)
    activeRecipeId: str | None = Field(default=None, max_length=200)
    recipes: dict[str, Progress] = Field(default_factory=dict)
    timers: list[Timer] = Field(default_factory=list, max_length=100)
    notes: dict[str, str] = Field(default_factory=dict)
    feedback: list[dict[str, Any]] = Field(default_factory=list, max_length=200)
    # The catalogue version the server sets when a recipe is saved (see
    # persistence.edited_recipe_session). Clients echo it back; the stored value
    # always wins. Phones re-read the recipe list only when it changes.
    recipesVersion: str | None = Field(default=None, max_length=64)

    @model_serializer(mode="wrap")
    def omit_absent_recipes_version(self, handler):
        data = handler(self)
        if self.recipesVersion is None:
            data.pop("recipesVersion", None)
        return data

    @field_validator("recipes", "notes")
    @classmethod
    def limited_maps(cls, value: dict) -> dict:
        if len(value) > 500 or any(len(key) > 200 for key in value):
            raise ValueError("Session contains too many recipes or oversized IDs")
        if any(isinstance(item, str) and len(item) > 10000 for item in value.values()):
            raise ValueError("Keep a recipe note below 10000 characters")
        return value

    @field_validator("feedback")
    @classmethod
    def limited_feedback(cls, value: list[dict]) -> list[dict]:
        if len(json.dumps(value, allow_nan=False)) > 100000:
            raise ValueError("Feedback is too large")
        return value


class ImportURL(StrictModel):
    url: str = Field(min_length=1, max_length=4096)


class ImportText(StrictModel):
    title: str = Field(default="My recipe", max_length=300)
    text: str = Field(min_length=1, max_length=100000)


class MealieImport(StrictModel):
    slug: str = Field(min_length=1, max_length=200)


class PairClaim(StrictModel):
    code: str = Field(pattern=r"^[0-9]{4}$")


class RateLimiter:
    """In-memory sliding-window limit per client (Cloud Run runs one instance).

    It only slows spam and guessing; the live-pairing cap in storage is the
    backstop. At most `max_keys` clients are tracked: stale clients are pruned
    at most once per `window / 10`, never on every request, and a new client
    arriving while the table is still full is refused rather than tracked.
    """

    def __init__(self, limit: int, window: float, clock, max_keys: int = 10000):
        self.limit, self.window, self.clock, self.max_keys = limit, window, clock, max_keys
        self.hits: dict[str, deque] = {}
        self.lock = threading.Lock()
        self.pruned_at = float("-inf")

    def _room_for(self, key: str, now: float) -> bool:
        if key in self.hits or len(self.hits) < self.max_keys:
            return True
        if now - self.pruned_at >= self.window / 10:
            self.pruned_at = now
            for stale in [name for name, hits in self.hits.items() if not hits or hits[-1] <= now - self.window]:
                del self.hits[stale]
        return len(self.hits) < self.max_keys

    def _recent(self, key: str, now: float) -> deque:
        hits = self.hits.setdefault(key, deque())
        while hits and hits[0] <= now - self.window:
            hits.popleft()
        return hits

    def blocked(self, key: str) -> bool:
        with self.lock:
            now = self.clock()
            if key not in self.hits:
                return not self._room_for(key, now)
            return len(self._recent(key, now)) >= self.limit

    def hit(self, key: str) -> bool:
        """Record one event; False when the client is already over the limit."""
        with self.lock:
            now = self.clock()
            if not self._room_for(key, now):
                return False
            hits = self._recent(key, now)
            if len(hits) >= self.limit:
                return False
            hits.append(now)
            return True


def trusted_proxy_hops() -> int:
    try:
        return min(5, max(1, int(os.getenv("MISE_TRUSTED_PROXY_HOPS", "1"))))
    except ValueError:
        return 1


def client_key(request: Request) -> str:
    """The caller's address for rate limits.

    On Cloud Run every request arrives from Google's front end, which APPENDS
    the address that connected to it to X-Forwarded-For. Entries to the left
    of the trusted ones are whatever the caller sent, so the address is read
    from the right: MISE_TRUSTED_PROXY_HOPS (default 1) entries from the end.
    Raise it only when every route to the service passes through that many
    appending proxies; otherwise a direct caller could choose its own key.
    IPv6 callers are keyed by their /64, which one subscriber usually holds.
    """
    address = request.client.host if request.client else "unknown"
    forwarded = [part.strip() for part in request.headers.get("x-forwarded-for", "").split(",")]
    if os.getenv("K_SERVICE") and forwarded and forwarded[-1]:
        address = forwarded[max(0, len(forwarded) - trusted_proxy_hops())]
    try:
        parsed = ipaddress.ip_address(address)
    except ValueError:
        return address[:100]
    if parsed.version == 6:
        return str(ipaddress.ip_network(f"{parsed}/64", strict=False))
    return str(parsed)


def secret_hash(value: str) -> str:
    return hashlib.sha256(value.encode()).hexdigest()


# Pairing and claim IDs travel only in these headers. Module level, because
# this module's annotations are resolved from its globals.
PairIdHeader = Annotated[str | None, Header(alias="x-mise-pair", min_length=20, max_length=200)]
ClaimIdHeader = Annotated[str | None, Header(alias="x-mise-claim", min_length=20, max_length=200)]


def phone_label(user_agent: str | None) -> str:
    """A short, generic name for the device that entered a code, for "Pair with this …?".

    Only a coarse family is kept: never the full User-Agent string.
    """
    agent = user_agent or ""
    if "iPhone" in agent:
        return "iPhone"
    if "iPad" in agent:
        return "iPad"
    if "Android" in agent:
        return "Android phone"
    if "Macintosh" in agent or "Mac OS X" in agent:
        return "Mac"
    return "phone or computer"


class HelpRequest(StrictModel):
    recipeId: str = Field(min_length=1, max_length=200)
    stepIndex: int = Field(ge=0, le=199)
    question: str = Field(min_length=1, max_length=1000)


def _due_session(payload: dict[str, Any]) -> dict[str, Any]:
    # Old SQLite sessions acquire the optional field without discarding their state.
    for progress in payload["recipes"].values():
        progress.setdefault("cook", None)
    now = time.time() * 1000
    for timer in payload["timers"]:
        if timer["status"] == "running" and timer["deadline"] <= now:
            timer["status"] = "due"
    return payload


class ApiGZip:
    """Gzip /api/ responses of at least `minimum_size` bytes for clients that accept it.

    Firebase Hosting already compresses the static client; API responses come
    from Cloud Run uncompressed (the whole recipe library was ~225 KB on the
    glasses link). Only /api/ is wrapped: the manifest and static files keep
    their exact bytes. Registered inside the request-bounds middleware, so
    request-size checks, security headers and Cache-Control are unchanged
    (the gzip responder only adds Content-Encoding and Vary: Accept-Encoding).
    """

    def __init__(self, app, minimum_size: int = 1000, compresslevel: int = 6) -> None:
        self.app = app
        self.gzip = GZipMiddleware(app, minimum_size=minimum_size, compresslevel=compresslevel)

    async def __call__(self, scope, receive, send) -> None:
        if scope["type"] == "http" and scope["path"].startswith("/api/"):
            await self.gzip(scope, receive, send)
        else:
            await self.app(scope, receive, send)


def load_seed_recipes(seed_path: Path) -> list[dict]:
    if not seed_path.exists():
        return []
    contents = json.loads(seed_path.read_text())
    recipes = contents.get("recipes", []) if isinstance(contents, dict) else contents
    return [Recipe.model_validate(raw).model_dump() for raw in recipes]


def initialise_database(db_path: Path, seed_path: Path) -> None:
    """Compatibility entry point for local tools; cloud startup never calls this."""
    persistence.SQLiteStore(db_path).initialise(load_seed_recipes(seed_path), Session().model_dump())


def parallel_cooking_status(steps: list[dict[str, Any]]) -> tuple[list, list]:
    running = [step for step in steps if step.get("startedAt") is not None and step.get("completedAt") is None]
    foreground = any(not step.get("background", False) for step in running)
    ready = [step for step in steps if step.get("startedAt") is None and step.get("completedAt") is None
             and (step.get("background", False) or not foreground)
             and all(steps[index].get("completedAt") is not None for index in step.get("dependsOn", []))
             and all(steps[index].get("startedAt") is not None for index in step.get("afterStart", []))]
    return running, ready


def parallel_cooking_help(recipe: dict[str, Any], question: str) -> str | None:
    """Ground status guidance in confirmations, never the recipe's array order."""
    if recipe.get("flowVersion") != 2 or recipe.get("instructionSource") != "guided-cook snapshot":
        return None
    next_question = any(term in question for term in ("next step", "what next", "what's next", "what is next",
                                                      "current step", "where am i", "what do i do", "what is happening", "what's happening"))
    time_question = any(term in question for term in ("time left", "time remaining", "how long left", "how long remaining"))
    if not next_question and not time_question:
        return None
    running, ready = parallel_cooking_status(recipe["steps"])
    now = time.time() * 1000
    due, continuing, due_indices = [], [], set()
    for step in running:
        if not step.get("background") and not step.get("timerSeconds"):
            continue
        label = step.get("runningLabel") or step["timerLabel"]
        checkpoint = step.get("checkpoint")
        if step.get("timerSeconds"):
            remaining = max(0, math.ceil((step["startedAt"] + step["timerSeconds"] * 1000 - now) / 1000))
            if remaining == 0:
                due_indices.add(step["index"])
                due.append(f"Check now — {label}. " + (f"Checkpoint: {checkpoint} " if checkpoint else "") + "Confirm after checking.")
            else:
                continuing.append(f"{label}: {remaining // 60}:{remaining % 60:02d} remaining.")
        else:
            continuing.append(f"{label}. Checkpoint: {checkpoint} Confirm when ready; no fixed duration is specified.")
    parts = due
    if next_question:
        foreground = next((step for step in running if not step.get("background")), None)
        if foreground and foreground["index"] not in due_indices:
            parts.append(f"Continue: {foreground['text']} Confirm when complete.")
        if ready:
            parts.append(f"Ready now: {ready[0]['text']}")
    parts.extend(continuing)
    if parts:
        return " ".join(parts)
    if all(step.get("completedAt") is not None for step in recipe["steps"]):
        return "All recipe checkpoints are complete."
    return "There are no active food timers." if time_question else "Complete the required checkpoints before starting another step."


def recipe_help(recipe: dict[str, Any], step_index: int, question: str, timers: list[dict[str, Any]] | None = None) -> str | None:
    """Answer data retrieval from the recipe exactly; freeform technique can use AI."""
    question = question.lower().strip()
    steps = recipe["steps"]
    current = steps[step_index]
    parallel_answer = parallel_cooking_help(recipe, question)
    if parallel_answer is not None:
        return parallel_answer
    if any(term in question for term in ("time left", "time remaining", "how long left", "how long remaining")):
        active = [timer for timer in (timers or []) if timer["recipeId"] == recipe["id"] and timer["status"] != "dismissed"]
        if not active:
            return "There are no active timers for this recipe."
        descriptions = []
        for timer in active:
            seconds = max(0, int((timer["deadline"] - time.time() * 1000) / 1000))
            remaining = f"{seconds // 60}:{seconds % 60:02d} remaining" if seconds else "ready to check"
            descriptions.append(f"{timer['label']}: {remaining}")
        return "; ".join(descriptions)
    if any(term in question for term in ("next step", "what next", "what's next", "what is next")):
        return steps[step_index + 1]["text"] if step_index + 1 < len(steps) else "This is the final recipe step. Confirm it when you are ready."
    if any(term in question for term in ("current step", "repeat", "where am i", "what do i do")):
        return current["text"]
    if any(term in question for term in ("ingredient", "how much", "quantity", "amount", "how many")):
        words = set(__import__("re").findall(r"[a-z]{3,}", question)) - {"how", "much", "many", "the", "what", "amount", "quantity", "ingredients", "ingredient", "need", "this", "for", "add"}
        guided = recipe.get("instructionSource") == "guided-cook snapshot"
        snapshot_amounts = current["ingredients"] if guided else []
        snapshot_matches = [item for item in snapshot_amounts if any(word in item.lower() for word in words)] if words else snapshot_amounts
        matched = [item for item in recipe["ingredients"] if any(word in item.lower() for word in words)] if words else []
        values = snapshot_matches or matched or current["ingredients"] or recipe["ingredients"]
        prefix = "Saved step amounts: " if snapshot_matches else "Current recipe library amounts: " if guided else "Recipe amounts: "
        # Help reads amounts as written; a cook started at other servings says so
        # rather than guessing a scaled amount here.
        servings = recipe.get("cookServings")
        note = (f" These are the recipe's amounts for {servings['baseServings']} servings; this cook is for {servings['servings']}."
                if servings and servings["servings"] != servings["baseServings"] else "")
        return prefix + "; ".join(values[:12]) + note if values else "This recipe does not list ingredient amounts."
    if any(term in question for term in ("how long", "timer", "minutes", "duration")):
        if current["timerSeconds"]:
            if current.get("startedAt") is not None:
                if current.get("completedAt") is not None:
                    return "You marked this cooking step complete. " + current["text"]
                seconds = max(0, int((current["startedAt"] + current["timerSeconds"] * 1000 - time.time() * 1000) / 1000))
                remaining = f"{seconds // 60}:{seconds % 60:02d} remaining" if seconds else "ready to check"
                return f"{current['timerLabel']}: {remaining}. {current['text']}"
            seconds = current["timerSeconds"]
            duration = f"{seconds / 60:g} minutes" if seconds >= 60 else f"{seconds} seconds"
            return f"This step suggests {duration}. Start the timer when you begin; check the food when it ends. {current['text']}"
        return "No timer is specified for this step. " + current["text"]
    return None


def create_app(db_path: str | Path | None = None, seed_path: str | Path | None = None, access_token: str | None = None, public_origin: str | None = None,
               *, storage: str | None = None, store: Any = None, open_cooking: bool | None = None,
               clock=None) -> FastAPI:
    database = Path(db_path or os.getenv("MISE_DB_PATH", BASE_DIR / "data" / "mise.sqlite3"))
    seed = Path(seed_path or BASE_DIR / "data" / "recipes.json")
    token = os.getenv("MISE_ACCESS_TOKEN", "") if access_token is None else access_token
    glasses_origin = os.getenv("MISE_PUBLIC_ORIGIN", "") if public_origin is None else public_origin
    # Test-period switch: cooking (recipes, session, help) opens without the key
    # so the glasses need no sign-in. Catalogue edits, imports and setup keep
    # requiring the key, and the key itself must still be configured.
    open_kitchen = os.getenv("MISE_OPEN_KITCHEN", "") == "1" if open_cooking is None else open_cooking

    storage_kind = storage or os.getenv("MISE_STORAGE", "sqlite")
    now = clock or time.time
    pair_starts = RateLimiter(20, 600, now)       # new codes per client per 10 min
    pair_rotations = RateLimiter(30, 600, now)    # replaced codes per client per 10 min (about one a minute)
    failed_claims = RateLimiter(10, 600, now)     # wrong codes per client per 10 min

    @asynccontextmanager
    async def lifespan(application: FastAPI):
        nonlocal store
        if storage_kind not in ("sqlite", "firestore"):
            raise RuntimeError("MISE_STORAGE must be sqlite or firestore")
        if os.getenv("K_SERVICE"):
            if storage_kind != "firestore" or (store is not None and store.kind != "firestore"):
                raise RuntimeError("Cloud Run requires MISE_STORAGE=firestore; SQLite would lose saved cooks on restart")
            if not token.strip():
                raise RuntimeError("Cloud Run requires MISE_ACCESS_TOKEN before serving a kitchen")
        if store is None:
            store = (persistence.FirestoreStore(
                project=os.getenv("MISE_FIRESTORE_PROJECT") or os.getenv("GOOGLE_CLOUD_PROJECT") or None,
                namespace=os.getenv("MISE_FIRESTORE_NAMESPACE", "mise"),
                database=os.getenv("MISE_FIRESTORE_DATABASE", "(default)"),
            ) if storage_kind == "firestore" else persistence.SQLiteStore(database))
        store.initialise(load_seed_recipes(seed), Session().model_dump())
        application.state.store = store
        yield

    app = FastAPI(title="Mise cooking companion", version="0.1.0", lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)
    app.state.db_path = database

    @app.exception_handler(RequestValidationError)
    async def invalid_request(_: Request, exc: RequestValidationError):
        # Echoing a rejected NaN/Infinity value would make JSONResponse itself fail.
        # Field locations and messages are enough for clients to correct a request.
        errors = [{key: error[key] for key in ("type", "loc", "msg")} for error in exc.errors()]
        return JSONResponse({"detail": errors}, status_code=422)

    # Registered before request_bounds, so it sits inside it: it sees each
    # route's complete body (a response re-streamed by the outer middleware
    # would always be compressed and lose its Content-Length), and the outer
    # middleware still adds the security and Cache-Control headers.
    app.add_middleware(ApiGZip, minimum_size=1000)

    @app.middleware("http")
    async def request_bounds(request: Request, call_next):
        if not token and request.url.path.startswith("/api/"):
            hostname = request.url.hostname or ""
            try:
                local_host = hostname == "localhost" or ipaddress.ip_address(hostname).is_loopback
            except ValueError:
                local_host = False
            if not local_host:
                return JSONResponse({"detail": "Set an access token before serving through a non-local hostname."}, status_code=400)
        if request.url.path.startswith("/api/") and request.method in ("POST", "PUT", "PATCH"):
            try:
                content_length = int(request.headers.get("content-length", "0"))
            except ValueError:
                return JSONResponse({"detail": "Invalid Content-Length"}, status_code=400)
            if content_length > 500000:
                return JSONResponse({"detail": "Request is too large"}, status_code=413)
            chunks = []
            size = 0
            async for chunk in request.stream():
                size += len(chunk)
                if size > 500000:
                    return JSONResponse({"detail": "Request is too large"}, status_code=413)
                chunks.append(chunk)
            request._body = b"".join(chunks)
        response = await call_next(request)
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["Referrer-Policy"] = "no-referrer"
        # The prototype serves an unversioned ES-module graph. Keep documents,
        # styles and every imported module fresh together when the UI changes.
        if (request.url.path.startswith("/api/")
                or request.url.path in ("/", "/glasses")
                or Path(request.url.path).suffix in (".html", ".js", ".css")):
            response.headers["Cache-Control"] = "no-store"
        return response

    def bearer(authorization: str | None) -> str:
        return authorization[7:] if authorization and authorization.startswith("Bearer ") else ""

    def is_kitchen_key(supplied: str) -> bool:
        return bool(token) and hmac.compare_digest(supplied.encode(), token.encode())

    def paired_device(supplied: str) -> dict | None:
        """A paired glasses token, looked up by its SHA-256 (the token is never stored)."""
        if not supplied or len(supplied) > 200:
            return None
        digest = secret_hash(supplied)
        device = store.get_device(digest)
        if device is None or not hmac.compare_digest(device["token_hash"].encode(), digest.encode()):
            return None
        current = now()
        if current - device["last_seen"] >= 60:
            store.touch_device(digest, current)
        return device

    def unauthorised() -> HTTPException:
        return HTTPException(401, "Enter the app access token to connect.", headers={"WWW-Authenticate": "Bearer"})

    def require_key(authorization: str | None = Header(default=None)) -> None:
        """Kitchen key only: catalogue edits, imports, setup, pairing and device management.

        A paired device token is refused here. Glasses only cook; a lost or
        stolen pair of glasses must not be able to pair more devices, forget
        the owner's devices, change recipes, spend on imports or read setup.
        """
        if not token:
            return
        supplied = bearer(authorization)
        if is_kitchen_key(supplied):
            return
        if paired_device(supplied) is not None:
            raise HTTPException(403, "This needs the kitchen key.")
        raise unauthorised()

    def require_auth(authorization: str | None = Header(default=None)) -> None:
        """Cooking: the kitchen key or a paired device token."""
        if token:
            supplied = bearer(authorization)
            if not is_kitchen_key(supplied) and paired_device(supplied) is None:
                raise unauthorised()

    auth = [Depends(require_key)]
    cooking = [] if open_kitchen else [Depends(require_auth)]

    @app.exception_handler(integrations.IntegrationError)
    async def integration_error(_: Request, exc: integrations.IntegrationError):
        return JSONResponse({"detail": str(exc)}, status_code=400)

    @app.exception_handler(persistence.RecipeNotFound)
    async def missing_recipe(_: Request, exc: persistence.RecipeNotFound):
        return JSONResponse({"detail": "Recipe not found"}, status_code=404)

    @app.exception_handler(persistence.RevisionConflict)
    async def revision_conflict(_: Request, exc: persistence.RevisionConflict):
        return JSONResponse({"detail": {
            "message": "Another screen updated this cooking session. Reload and retry your action.",
            "current": _due_session(exc.current),
        }}, status_code=409)

    @app.exception_handler(persistence.PayloadTooLarge)
    async def large_saved_payload(_: Request, exc: persistence.PayloadTooLarge):
        return JSONResponse({"detail": str(exc)}, status_code=413)

    def get_recipe(recipe_id: str) -> dict[str, Any]:
        return store.get_recipe(recipe_id)

    def save_recipe(raw: dict[str, Any], *, require_existing: bool = False) -> dict[str, Any]:
        try:
            recipe = Recipe.model_validate(raw)
        except ValidationError as exc:
            raise integrations.IntegrationError("Imported recipe data was incomplete or too large. Try pasting the recipe text.") from exc
        return store.save_recipe(recipe.model_dump(), require_existing=require_existing)

    @app.get("/api/status")
    def status():
        return {"aiConfigured": integrations.ai_configured(), "mealieConfigured": integrations.mealie_configured(), "authRequired": bool(token) and not open_kitchen, "openKitchen": open_kitchen,
                "pairingAvailable": bool(token)}

    def pairing_needs_key() -> None:
        if not token:
            raise HTTPException(400, "Pairing needs a kitchen key.")

    def pair_header(value: str | None, name: str = "X-Mise-Pair") -> str:
        # Pairing and claim IDs are accepted only in headers, never in the URL,
        # so they cannot be read back from request URLs or access logs.
        if not value:
            raise HTTPException(422, f"A pairing ID is required in the {name} header.")
        return value

    def new_code() -> str:
        return f"{secrets.randbelow(10 ** persistence.CODE_DIGITS):0{persistence.CODE_DIGITS}d}"

    @app.post("/api/pair/start")
    def pair_start(request: Request, x_mise_pair: PairIdHeader = None):
        """A new code for the glasses. With X-Mise-Pair it replaces that waiting code (rotation)."""
        pairing_needs_key()
        replaces = secret_hash(x_mise_pair) if x_mise_pair else None
        # Replacing a live waiting code keeps the pool the same size, so it has
        # its own allowance; any other request counts as a new code.
        rotating = replaces is not None and store.pairing_status(replaces, now())["state"] == "pending"
        if not (pair_rotations if rotating else pair_starts).hit(client_key(request)):
            raise HTTPException(429, "Too many pairing codes. Wait a few minutes and try again.")
        pair_id = secrets.token_urlsafe(32)
        try:
            pending = store.create_pairing(secret_hash(pair_id), now(), new_code, replaces=replaces)
        except persistence.PairingReplaced as exc:
            # The old code was entered on a phone a moment ago: keep it for approval.
            raise HTTPException(409, "This code was just entered on a phone.") from exc
        except persistence.PairingLimit as exc:
            raise HTTPException(429, "Pairing is busy. Try again in a few minutes.") from exc
        return {"code": pending["code"], "pairId": pair_id, "expiresAt": pending["expires_at"] * 1000}

    @app.get("/api/pair/status")
    def pair_status(x_mise_pair: PairIdHeader = None):
        pairing_needs_key()
        result = store.pairing_status(secret_hash(pair_header(x_mise_pair)), now())
        if result["state"] == "pending":
            return {"state": "pending", "expiresAt": result["expires_at"] * 1000}
        if result["state"] == "claimed":
            # Awaiting approval on the glasses; the token comes only from /approve.
            return {"state": "claimed", "phone": result["label"] or "phone or computer", "expiresAt": result["expires_at"] * 1000}
        if result["state"] == "cancelled":
            # The phone withdrew its claim before the glasses approved it.
            return {"state": "cancelled"}
        return {"state": "expired"}

    @app.post("/api/pair/cancel")
    def pair_cancel(x_mise_pair: PairIdHeader = None):
        """The glasses stop showing a waiting code (they signed in another way or left)."""
        pairing_needs_key()
        store.cancel_pairing(secret_hash(pair_header(x_mise_pair)), now())
        return {"state": "cancelled"}

    # Approve and decline are authorised by the pairing ID alone: only the
    # glasses showing the code hold it. The kitchen key or a device token is
    # not enough, so a phone can never approve its own claim.
    @app.post("/api/pair/approve")
    def pair_approve(x_mise_pair: PairIdHeader = None):
        pairing_needs_key()
        issued: dict[str, str] = {}

        def new_device() -> dict:
            # Only called for a claimed code.
            issued["token"] = secrets.token_urlsafe(32)
            return {"token_hash": secret_hash(issued["token"]), "label": "Glasses"}

        result = store.approve_pairing(secret_hash(pair_header(x_mise_pair)), now(), new_device)
        if result["state"] != "paired":
            raise HTTPException(409, "This pairing is no longer waiting for approval.")
        # Delivered exactly once: a second approval is refused.
        return JSONResponse({"state": "paired", "deviceToken": issued["token"]}, headers={"Cache-Control": "no-store"})

    @app.post("/api/pair/decline")
    def pair_decline(x_mise_pair: PairIdHeader = None):
        pairing_needs_key()
        result = store.decline_pairing(secret_hash(pair_header(x_mise_pair)), now())
        if result["state"] != "declined":
            raise HTTPException(409, "This pairing is no longer waiting for approval.")
        return {"state": "declined"}

    @app.post("/api/pair/claim", dependencies=auth)
    def pair_claim(body: PairClaim, request: Request):
        pairing_needs_key()
        client = client_key(request)
        if failed_claims.blocked(client):
            raise HTTPException(429, "Too many wrong codes. Wait ten minutes and try again.")
        claim_id = secrets.token_urlsafe(32)
        try:
            claimed = store.claim_pairing(body.code, now(), secret_hash(claim_id), phone_label(request.headers.get("user-agent")))
        except persistence.PairingLimit as exc:
            raise HTTPException(409, "Too many glasses are paired. Forget paired glasses first.") from exc
        except persistence.PairingRotated as exc:
            # A real code that changed a moment ago: not a wrong guess.
            raise HTTPException(410, "Your glasses just showed a new code. Enter the new one.") from exc
        if not claimed:
            failed_claims.hit(client)
            raise HTTPException(404, "That code did not match. Check the code on your glasses and try again.")
        return JSONResponse({"claimed": True, "claimId": claim_id, "expiresAt": (now() + persistence.CLAIM_COLLECT_SECONDS) * 1000},
                            headers={"Cache-Control": "no-store"})

    @app.get("/api/pair/claim-status", dependencies=auth)
    def pair_claim_status(x_mise_claim: ClaimIdHeader = None):
        """The phone's view of its claim: waiting, paired, declined or expired."""
        pairing_needs_key()
        return {"state": store.claim_status(secret_hash(pair_header(x_mise_claim, "X-Mise-Claim")), now())}

    @app.post("/api/pair/claim-cancel", dependencies=auth)
    def pair_claim_cancel(x_mise_claim: ClaimIdHeader = None):
        """The phone gives up waiting: its claim can no longer be approved on the glasses.

        Returns cancelled, or the outcome that was already decided (paired, declined, expired).
        """
        pairing_needs_key()
        return {"state": store.cancel_claim(secret_hash(pair_header(x_mise_claim, "X-Mise-Claim")), now())}

    @app.get("/api/devices", dependencies=auth)
    def list_devices():
        pairing_needs_key()
        return {"devices": [{"label": device["label"], "createdAt": device["created_at"] * 1000,
                             "lastSeen": device["last_seen"] * 1000} for device in store.list_devices()]}

    @app.delete("/api/devices", dependencies=auth)
    def forget_devices():
        pairing_needs_key()
        return {"forgotten": store.forget_devices()}

    @app.get("/api/recipes", dependencies=cooking)
    def recipes():
        return {"recipes": store.list_recipes()}

    @app.get("/api/recipes/{recipe_id:path}", dependencies=cooking)
    def one_recipe(recipe_id: Annotated[str, PathParam(min_length=1, max_length=200)]):
        # Glasses load only the recipe they cook instead of the whole library.
        # ":path" keeps IDs containing an encoded slash reachable.
        return get_recipe(recipe_id)

    @app.get("/api/glasses-connection", dependencies=auth)
    def glasses_connection(recipeId: Annotated[str | None, Query(min_length=1, max_length=200)] = None):
        if recipeId is not None:
            get_recipe(recipeId)  # 404 for an unknown recipe; step videos are optional
        if not glasses_origin:
            return {"available": False, "reason": "not_configured"}
        try:
            return glasses_connect.connection_payload(glasses_origin, recipeId)
        except ValueError as exc:
            raise HTTPException(422, str(exc)) from exc

    @app.post("/api/import", dependencies=auth)
    def import_url(request: ImportURL):
        document, resolved_url = integrations.fetch_recipe_html(request.url)
        return save_recipe(integrations.parse_recipe_html(document, resolved_url))

    @app.put("/api/recipes/{recipe_id}", dependencies=auth)
    def update_recipe(recipe_id: str, request: Recipe):
        if request.id != recipe_id:
            raise HTTPException(422, "Recipe ID must match its URL")
        return save_recipe(request.model_dump(), require_existing=True)

    @app.post("/api/import-text", dependencies=auth)
    def import_text(request: ImportText):
        return save_recipe(integrations.parse_manual_recipe(request.title, request.text))

    @app.get("/api/mealie/recipes", dependencies=auth)
    def mealie_recipes():
        return {"recipes": integrations.list_mealie_recipes()}

    @app.post("/api/mealie/import", dependencies=auth)
    def mealie_import(request: MealieImport):
        return save_recipe(integrations.import_mealie_recipe(request.slug))

    @app.get("/api/session", dependencies=cooking)
    def read_session():
        return _due_session(store.read_session())

    def validate_session_references(payload: dict, known_recipes: dict) -> None:
        step_counts = {recipe_id: len(recipe["steps"]) for recipe_id, recipe in known_recipes.items()}
        for recipe_id, progress in payload["recipes"].items():
            if progress["cook"]:
                step_counts[recipe_id] = len(progress["cook"]["steps"])
            count = step_counts[recipe_id]
            if progress["stepIndex"] >= count or any(index >= count for index in progress["completed"]):
                raise HTTPException(422, "Session refers to a step outside this recipe")
            if any(index >= len(known_recipes[recipe_id]["ingredients"]) for index in progress["checkedIngredients"]):
                raise HTTPException(422, "Session refers to an ingredient outside this recipe")
            # Prep ticks name the library recipe's steps (not a cook's).
            if any(key[0] == "s" and int(key[1:]) >= len(known_recipes[recipe_id]["steps"])
                   for key in progress.get("prepChecked") or []):
                raise HTTPException(422, "Session refers to a preparation step outside this recipe")
        timer_ids = set()
        for timer in payload["timers"]:
            if timer["id"] in timer_ids or timer["stepIndex"] >= step_counts[timer["recipeId"]]:
                raise HTTPException(422, "Timer ID is duplicated or its step is invalid")
            timer_ids.add(timer["id"])

    @app.put("/api/session", dependencies=cooking)
    def save_session(request: Session):
        payload = request.model_dump()
        recipe_ids = set(payload["recipes"]) | {timer["recipeId"] for timer in payload["timers"]} | set(payload["notes"])
        if payload["activeRecipeId"]:
            recipe_ids.add(payload["activeRecipeId"])
        return store.save_session(_due_session(payload), recipe_ids, validate_session_references)

    @app.post("/api/help", dependencies=cooking)
    def help_recipe(request: HelpRequest):
        recipe = get_recipe(request.recipeId)
        session_state = read_session()
        progress = session_state["recipes"].get(request.recipeId, {})
        cook = progress.get("cook")
        timers = [timer for timer in session_state["timers"] if timer["recipeId"] == request.recipeId and timer["status"] != "dismissed"]
        if cook:
            # The saved cook is authoritative even after the library recipe changes.
            # Inline quantities belong to the snapshot; the whole ingredient list
            # still comes from the current recipe library and is labelled as such.
            recipe = dict(recipe, flowVersion=cook.get("flowVersion", 1), instructionSource="guided-cook snapshot",
                          cookServings={"servings": cook["servings"], "baseServings": cook["baseServings"]} if cook.get("servings") else None,
                          ingredientSource="Top-level ingredients use the current recipe library and were not snapshotted; step ingredients use the saved cook snapshot when present.",
                          steps=[dict(step, ingredients=step.get("ingredients", []), timerSeconds=step["plannedSeconds"], timerLabel=step["label"])
                                 for step in cook["steps"]])
            if recipe["flowVersion"] == 2:
                running, ready = parallel_cooking_status(recipe["steps"])
                # Freeform assistance receives the same deterministic readiness
                # context as local answers, including untouched snapshot metadata.
                recipe["runningStepIndices"] = [step["index"] for step in running]
                recipe["readyStepIndices"] = [step["index"] for step in ready]
                recipe["blockedStepIndices"] = [step["index"] for step in recipe["steps"]
                                                if step["startedAt"] is None and step not in ready]
            if cook["finishedAt"] is None:
                for step in cook["steps"]:
                    if step["startedAt"] is not None and step["completedAt"] is None and step["plannedSeconds"] is not None:
                        deadline = step["startedAt"] + step["plannedSeconds"] * 1000
                        # Expose derived timing as context only; help never changes state.
                        timers.append({"id": f"guided:{cook['id']}:{step['index']}", "recipeId": request.recipeId,
                                       "stepIndex": step["index"], "label": step["label"], "deadline": deadline,
                                       "status": "due" if deadline <= time.time() * 1000 else "running"})
        if request.stepIndex >= len(recipe["steps"]):
            raise HTTPException(422, "Step is outside this recipe")
        answer = recipe_help(recipe, request.stepIndex, request.question, timers)
        if answer is not None:
            return {"answer": answer, "source": "recipe"}
        # An open kitchen never spends on a paid AI provider for anonymous callers.
        if integrations.ai_configured() and not open_kitchen:
            context = {"progress": progress,
                       "timers": timers,
                       "nowMilliseconds": time.time() * 1000}
            return {"answer": integrations.ask_ai(recipe, request.stepIndex, request.question, context), "source": "ai"}
        current = recipe["steps"][request.stepIndex]
        return {"answer": "Recipe reference: " + current["text"] + "\nAI explanations are not configured. Use Ingredients or Next step for recipe details.", "source": "recipe"}

    web = BASE_DIR / "web"

    @app.get("/")
    def index():
        return FileResponse(web / "index.html")

    @app.get("/glasses")
    def glasses():
        page = web / "glasses.html"
        return FileResponse(page if page.exists() else web / "index.html")

    @app.api_route("/.well-known/meta-wearables-manifest.json", methods=["GET", "HEAD"])
    def wearables_manifest():
        # Meta's launcher asks for UTF-8 JSON with an explicit charset.
        return FileResponse(web / ".well-known" / "meta-wearables-manifest.json", media_type="application/json; charset=utf-8")

    # Mount only the public client directory: never serve database, env or Python files.
    if web.exists():
        app.mount("/", StaticFiles(directory=web), name="web")
    return app


app = create_app()


if __name__ == "__main__":
    import uvicorn

    host = os.getenv("MISE_HOST", "127.0.0.1")
    try:
        local = host == "localhost" or ipaddress.ip_address(host).is_loopback
    except ValueError:
        local = False
    if not local and not os.getenv("MISE_ACCESS_TOKEN"):
        raise SystemExit("Set MISE_ACCESS_TOKEN before binding beyond localhost.")
    uvicorn.run(app, host=host, port=int(os.getenv("MISE_PORT", "8765")), access_log=False)
