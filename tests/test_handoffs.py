"""Authored handoff metadata survives storage without changing saved cook history."""

import copy
import json
import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from server import Cook, Recipe, create_app


@pytest.fixture
def handoff_recipe():
    return {"id": "handoff-test", "title": "Vegetable handoffs", "flowVersion": 2, "steps": [
        {"text": "Add broccoli.", "timerLabel": "Broccoli", "background": True, "timerSeconds": 45,
         "checkpoint": "Add peas after 45 seconds.", "startLabel": "Broccoli in", "handoffTo": 1},
        {"text": "Add peas.", "timerLabel": "Peas", "background": True, "timerSeconds": 10,
         "checkpoint": "Lift out after 10–15 seconds.", "dependsOn": [0], "startLabel": "Peas in", "handoffTo": 2},
        {"text": "Lift out and cool.", "timerLabel": "Cool", "dependsOn": [1], "startLabel": "Vegetables out"},
    ]}


def snapshot(recipe):
    return {"id": "handoff-cook", "flowVersion": recipe["flowVersion"], "startedAt": 0, "steps": [
        {"index": index, "text": step["text"], "label": step["timerLabel"],
         "plannedSeconds": step.get("timerSeconds"), **{key: copy.deepcopy(value) for key, value in step.items()
          if key in {"background", "checkpoint", "dependsOn", "afterStart", "startLabel", "handoffTo"}}}
        for index, step in enumerate(recipe["steps"])
    ]}


@pytest.mark.parametrize("path,value", [
    (("flowVersion",), 1),
    (("steps", 0, "handoffTo"), -1),
    (("steps", 0, "handoffTo"), 0),
    (("steps", 0, "handoffTo"), 20),
    (("steps", 0, "handoffTo"), "1"),
    (("steps", 0, "handoffTo"), True),
    (("steps", 0, "handoffTo"), 1.5),
    (("steps", 0, "background"), False),
    (("steps", 0, "timerSeconds"), None),
    (("steps", 1, "dependsOn"), []),
    (("steps", 1, "startLabel"), None),
    (("steps", 1, "startLabel"), " "),
    (("steps", 1, "startLabel"), 5),
    (("steps", 1, "startLabel"), "x" * 151),
])
def test_invalid_handoff_metadata_rejected_in_recipe_and_snapshot(handoff_recipe, path, value):
    current = handoff_recipe
    for part in path[:-1]:
        current = current[part]
    current[path[-1]] = value
    with pytest.raises(ValidationError):
        Recipe.model_validate(handoff_recipe)
    with pytest.raises(ValidationError):
        Cook.model_validate(snapshot(handoff_recipe))


def test_multiple_sources_cannot_share_a_handoff_confirmation(handoff_recipe):
    handoff_recipe["steps"].append({"text": "Other pan.", "timerLabel": "Pan", "background": True,
                                   "timerSeconds": 30, "checkpoint": "Check.", "handoffTo": 1})
    handoff_recipe["steps"][1]["dependsOn"].append(3)
    with pytest.raises(ValidationError, match="timed handoff"):
        Recipe.model_validate(handoff_recipe)


def test_handoff_metadata_roundtrips_and_saved_physical_actions_survive_library_edits(tmp_path, handoff_recipe):
    seed = tmp_path / "recipes.json"
    seed.write_text(json.dumps([handoff_recipe]))
    config = {"db_path": tmp_path / "cooks.sqlite3", "seed_path": seed, "access_token": ""}
    cook = snapshot(handoff_recipe)
    cook["steps"][0].update(startedAt=1000, completedAt=90000)
    cook["steps"][1].update(startedAt=90000)
    with TestClient(create_app(**config), base_url="http://127.0.0.1") as client:
        recipe = client.get("/api/recipes").json()["recipes"][0]
        assert recipe["steps"][0]["handoffTo"] == 1
        assert recipe["steps"][1]["startLabel"] == "Peas in"
        state = client.get("/api/session").json()
        state["recipes"] = {recipe["id"]: {"stepIndex": 1, "completed": [0], "cook": cook}}
        response = client.put("/api/session", json=state)
        assert response.status_code == 200
        saved = response.json()["recipes"][recipe["id"]]["cook"]
        recipe["steps"][0]["handoffTo"] = None
        recipe["steps"][1]["startLabel"] = "Changed label"
        assert client.put(f"/api/recipes/{recipe['id']}", json=recipe).status_code == 200
    with TestClient(create_app(**config), base_url="http://127.0.0.1") as client:
        restored = client.get("/api/session").json()["recipes"][recipe["id"]]["cook"]
        assert restored == saved
        assert restored["steps"][1]["startLabel"] == "Peas in"
        assert restored["steps"][1]["startedAt"] + restored["steps"][1]["plannedSeconds"] * 1000 == 100000
        assert restored["steps"][1]["completedAt"] is None
        assert restored["steps"][2]["startedAt"] is None


def test_atomic_handoff_timestamps_are_valid_but_start_before_source_confirmation_is_not(handoff_recipe):
    cook = snapshot(handoff_recipe)
    cook["steps"][0].update(startedAt=1000, completedAt=90000)
    cook["steps"][1].update(startedAt=90000, completedAt=101000)
    cook["steps"][2].update(startedAt=101000)
    assert Cook.model_validate(cook).steps[2].completedAt is None
    cook["steps"][1]["startedAt"] = 89999
    with pytest.raises(ValidationError, match="required checkpoints"):
        Cook.model_validate(cook)


def test_existing_snapshots_without_handoffs_keep_original_dependency_graph(handoff_recipe):
    cook = snapshot(handoff_recipe)
    for step in cook["steps"]:
        step.pop("handoffTo", None)
        step.pop("startLabel", None)
    original = copy.deepcopy(cook)
    parsed = Cook.model_validate(cook).model_dump()
    assert cook == original
    assert all(step["handoffTo"] is None and step["startLabel"] is None for step in parsed["steps"])
    assert parsed["steps"][1]["dependsOn"] == [0]


def test_authored_handoffs_wait_for_equipment_before_short_food_timers():
    data = json.loads((Path(__file__).resolve().parent / "fixtures" / "recipes.json").read_text())[0]
    recipe = Recipe.model_validate(data)
    assert recipe.steps[4].dependsOn == [1, 3, 5]
    assert recipe.steps[5].afterStart == []
    assert recipe.steps[4].timerSeconds == 45
    assert recipe.steps[4].handoffTo == 6
    assert recipe.steps[6].timerSeconds == 10
    assert recipe.steps[6].handoffTo == 7
    assert recipe.steps[7].startLabel == "Pot drained"
