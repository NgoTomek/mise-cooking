"""Servings on a cook snapshot and Shop & prep ticks in the saved session."""

import copy
import json
import sqlite3
import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from server import Cook, create_app


@pytest.fixture
def recipe():
    return {
        "id": "test-pasta", "title": "Test pasta", "description": "Have a colander ready. A fixture.",
        "servings": "2", "sourceUrl": "https://example.com/pasta", "ingredients": ["200 g pasta", "1 tbsp oil"],
        "steps": [{"text": "Boil pasta for 10 minutes.", "ingredients": ["200 g pasta"], "timerSeconds": 600, "timerLabel": "Pasta"},
                  {"text": "Drain, then add oil.", "ingredients": ["1 tbsp oil"], "timerSeconds": None, "timerLabel": ""}],
        "tags": ["Test"], "totalMinutes": 15,
    }


@pytest.fixture
def app_config(tmp_path, recipe, monkeypatch):
    for name in ("MISE_ACCESS_TOKEN", "MISE_OPEN_KITCHEN", "MEALIE_URL", "MEALIE_API_TOKEN", "OPENAI_API_KEY", "OPENAI_MODEL"):
        monkeypatch.delenv(name, raising=False)
    seed = tmp_path / "recipes.json"
    seed.write_text(json.dumps([recipe]))
    return {"db_path": tmp_path / "session.sqlite3", "seed_path": seed, "access_token": ""}


@pytest.fixture
def client(app_config):
    with TestClient(create_app(**app_config), base_url="http://127.0.0.1") as test_client:
        yield test_client


def cook_payload(**extra):
    """A cook as the client saves it (every step field present)."""
    raw = raw_cook(**extra)
    try:
        return Cook.model_validate(raw).model_dump()
    except Exception:
        return raw  # invalid on purpose: sent as-is


def raw_cook(**extra):
    return {"id": "cook-1", "startedAt": 1000, "finishedAt": None, "flowVersion": 1, "steps": [
        {"index": 0, "text": "Boil pasta for 10 minutes.", "label": "Pasta", "plannedSeconds": 600,
         "startedAt": None, "completedAt": None, "ingredients": ["200 g pasta"], "video": None, "checkpoint": None},
        {"index": 1, "text": "Drain, then add oil.", "label": "Step 2", "plannedSeconds": None,
         "startedAt": None, "completedAt": None, "ingredients": ["1 tbsp oil"], "video": None, "checkpoint": None},
    ], **extra}


def put_progress(client, progress):
    state = client.get("/api/session").json()
    state["activeRecipeId"] = "test-pasta"
    state["recipes"] = {"test-pasta": progress}
    return client.put("/api/session", json=state)


def test_cook_servings_round_trip_and_survive_restart(app_config):
    with TestClient(create_app(**app_config), base_url="http://127.0.0.1") as client:
        saved = put_progress(client, {"stepIndex": 0, "completed": [], "checkedIngredients": [], "cook": cook_payload(servings=4, baseServings=2)})
        assert saved.status_code == 200
        assert saved.json()["recipes"]["test-pasta"]["cook"]["servings"] == 4
    with TestClient(create_app(**app_config), base_url="http://127.0.0.1") as client:
        cook = client.get("/api/session").json()["recipes"]["test-pasta"]["cook"]
        assert (cook["servings"], cook["baseServings"]) == (4, 2)
        # Timers and amount lines in the snapshot are untouched by servings.
        assert cook["steps"][0]["plannedSeconds"] == 600
        assert cook["steps"][0]["ingredients"] == ["200 g pasta"]


def test_cook_without_servings_keeps_its_exact_shape(client):
    cook = cook_payload()
    saved = put_progress(client, {"stepIndex": 0, "completed": [], "checkedIngredients": [], "cook": cook})
    assert saved.status_code == 200
    stored = client.get("/api/session").json()["recipes"]["test-pasta"]
    assert stored["cook"] == cook
    assert "servings" not in stored["cook"] and "baseServings" not in stored["cook"]
    assert "prepChecked" not in stored
    assert set(Cook.model_validate(cook).model_dump()) == set(cook)


def test_legacy_stored_cook_reads_and_saves_unchanged(client, app_config):
    legacy = client.get("/api/session").json()
    legacy["recipes"] = {"test-pasta": {"stepIndex": 0, "completed": [], "checkedIngredients": [1], "cook": cook_payload()}}
    with sqlite3.connect(app_config["db_path"]) as connection:
        connection.execute("UPDATE session SET payload=? WHERE id=1", (json.dumps(legacy),))
    read = client.get("/api/session").json()
    assert read["recipes"]["test-pasta"] == legacy["recipes"]["test-pasta"]
    saved = client.put("/api/session", json=read)
    assert saved.status_code == 200
    assert saved.json()["recipes"]["test-pasta"] == legacy["recipes"]["test-pasta"]


@pytest.mark.parametrize("extra", [
    {"servings": 0, "baseServings": 2}, {"servings": 13, "baseServings": 2}, {"servings": 4, "baseServings": 0},
    {"servings": 4, "baseServings": 13}, {"servings": 4}, {"baseServings": 2}, {"servings": 2.5, "baseServings": 2},
    {"servings": "4", "baseServings": 2}, {"servings": True, "baseServings": 2}, {"servings": None, "baseServings": 2},
])
def test_invalid_cook_servings_are_refused_without_replacing_the_session(client, extra):
    before = client.get("/api/session").json()
    response = put_progress(client, {"stepIndex": 0, "completed": [], "checkedIngredients": [], "cook": cook_payload(**extra)})
    assert response.status_code == 422
    assert client.get("/api/session").json() == before


@pytest.mark.parametrize("servings", [1, 12])
def test_servings_bounds_are_inclusive(client, servings):
    response = put_progress(client, {"stepIndex": 0, "completed": [], "checkedIngredients": [], "cook": cook_payload(servings=servings, baseServings=12)})
    assert response.status_code == 200


def test_prep_ticks_round_trip_deduplicated_and_separate_from_the_cook(client):
    cook = cook_payload(servings=4, baseServings=2)
    saved = put_progress(client, {"stepIndex": 0, "completed": [], "checkedIngredients": [0], "cook": cook,
                                  "prepChecked": ["s1", "d0", "s1"]})
    assert saved.status_code == 200
    progress = client.get("/api/session").json()["recipes"]["test-pasta"]
    assert progress["prepChecked"] == ["s1", "d0"]
    assert progress["checkedIngredients"] == [0]
    assert progress["cook"] == cook
    # Clearing every tick keeps an empty list; it never touches the cook.
    progress["prepChecked"] = []
    state = client.get("/api/session").json()
    state["recipes"]["test-pasta"] = progress
    assert client.put("/api/session", json=state).json()["recipes"]["test-pasta"]["prepChecked"] == []


@pytest.mark.parametrize("ticks", [
    ["s2"], ["x1"], ["s"], ["s1000"], ["S1"], [" s1"], ["s-1"], [1], ["d1234"], [f"d{i}" for i in range(61)],
])
def test_invalid_prep_ticks_are_refused(client, ticks):
    before = client.get("/api/session").json()
    response = put_progress(client, {"stepIndex": 0, "completed": [], "checkedIngredients": [], "prepChecked": ticks})
    assert response.status_code == 422
    assert client.get("/api/session").json() == before


def test_recipe_edit_drops_prep_ticks_for_removed_steps_and_keeps_the_rest(client):
    assert put_progress(client, {"stepIndex": 0, "completed": [], "checkedIngredients": [], "prepChecked": ["s0", "s1", "d0"]}).status_code == 200
    recipe = client.get("/api/recipes").json()["recipes"][0]
    recipe["steps"] = recipe["steps"][:1]
    assert client.put("/api/recipes/test-pasta", json=recipe).status_code == 200
    assert client.get("/api/session").json()["recipes"]["test-pasta"]["prepChecked"] == ["s0", "d0"]


def test_help_says_whose_amounts_it_quotes_for_a_scaled_cook(client):
    assert put_progress(client, {"stepIndex": 0, "completed": [], "checkedIngredients": [], "cook": cook_payload(servings=4, baseServings=2)}).status_code == 200
    answer = client.post("/api/help", json={"recipeId": "test-pasta", "stepIndex": 0, "question": "How much pasta?"}).json()["answer"]
    assert "200 g pasta" in answer
    assert "for 2 servings; this cook is for 4" in answer
    plain = copy.deepcopy(cook_payload())
    assert put_progress(client, {"stepIndex": 0, "completed": [], "checkedIngredients": [], "cook": plain}).status_code == 200
    answer = client.post("/api/help", json={"recipeId": "test-pasta", "stepIndex": 0, "question": "How much pasta?"}).json()["answer"]
    assert "servings" not in answer
