"""Behaviour tests for durable sessions, imports and integration boundaries."""

import copy
import json
import socket
import sqlite3
import sys
import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import integrations
from server import Cook, create_app


@pytest.fixture
def recipe():
    return {
        "id": "test-pasta", "title": "Test pasta", "description": "A fixture.",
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


@pytest.mark.parametrize("path", ["/", "/glasses", "/app.js", "/parallel-ui.js", "/guided-ui.js", "/parallel.css", "/api/session"])
def test_unversioned_client_and_session_are_not_cached(client, path):
    response = client.get(path)
    assert response.status_code == 200
    assert response.headers["Cache-Control"] == "no-store"


@pytest.fixture
def cook():
    return Cook.model_validate({"id": "cook-1", "startedAt": 1000, "finishedAt": None, "steps": [
        {"index": 0, "text": "Boil pasta for 10 minutes.", "label": "Boil pasta", "plannedSeconds": 600,
         "startedAt": 1000, "completedAt": 601000, "ingredients": [], "video": None, "checkpoint": None},
        {"index": 1, "text": "Drain, then add oil.", "label": "Drain pasta", "plannedSeconds": None,
         "startedAt": 601000, "completedAt": None, "ingredients": [], "video": None, "checkpoint": None},
    ]}).model_dump()


@pytest.fixture
def video():
    return {"url": "https://media.example/pasta.mp4", "sourceUrl": "https://example.com/pasta",
            "posterUrl": None, "credit": "Example cook", "caption": "Drain the pasta without rinsing.", "startSeconds": 12.5, "endSeconds": 18.75}


def test_timer_becomes_due_and_session_survives_restart(app_config):
    with TestClient(create_app(**app_config), base_url="http://127.0.0.1") as client:
        state = client.get("/api/session").json()
        state.update({"activeRecipeId": "test-pasta", "recipes": {"test-pasta": {"stepIndex": 0, "completed": [], "checkedIngredients": [0]}},
                      "notes": {"test-pasta": "Use a larger pan next time."},
                      "timers": [{"id": "timer-1", "recipeId": "test-pasta", "stepIndex": 0, "label": "Pasta", "deadline": time.time() * 1000 - 1, "status": "running"}]})
        saved = client.put("/api/session", json=state)
        assert saved.status_code == 200
        assert saved.json()["revision"] == 1
        assert saved.json()["timers"][0]["status"] == "due"
        assert saved.json()["recipes"]["test-pasta"]["completed"] == []
    with TestClient(create_app(**app_config), base_url="http://127.0.0.1") as client:
        state = client.get("/api/session").json()
        assert state["notes"]["test-pasta"] == "Use a larger pan next time."
        assert state["timers"][0]["status"] == "due"
        assert state["recipes"]["test-pasta"]["checkedIngredients"] == [0]


def test_bundled_recipes_start_and_preserve_prep_phase(tmp_path):
    seed = Path(__file__).resolve().parents[1] / "data" / "recipes.json"
    with TestClient(create_app(db_path=tmp_path / "bundled.sqlite3", seed_path=seed, access_token=""), base_url="http://127.0.0.1") as client:
        recipes = client.get("/api/recipes").json()["recipes"]
        seed_contents = json.loads(seed.read_text())
        assert len(recipes) == len(seed_contents.get("recipes", []) if isinstance(seed_contents, dict) else seed_contents)
        assert len(recipes) == 10
        assert all(step["video"] is None for recipe in recipes for step in recipe["steps"]), "The bundled recipes have no step clips"
        assert all(recipe["flowVersion"] == 1 for recipe in recipes)
        pancakes = next(recipe for recipe in recipes if recipe["id"] == "banana-pancakes")
        assert [step["timerSeconds"] for step in pancakes["steps"] if step["timerSeconds"]] == [90, 120, 90]
        assert all(isinstance(recipe["servings"], str) for recipe in recipes)
        assert any(step["phase"] == "prep" for recipe in recipes for step in recipe["steps"])


def test_stale_session_does_not_overwrite_other_screen(client):
    original = client.get("/api/session").json()
    updated = dict(original, activeRecipeId="test-pasta")
    assert client.put("/api/session", json=updated).status_code == 200
    stale = client.put("/api/session", json=original)
    assert stale.status_code == 409
    assert stale.json()["detail"]["current"]["activeRecipeId"] == "test-pasta"
    assert client.get("/api/session").json()["activeRecipeId"] == "test-pasta"


def test_session_rejects_unknown_and_out_of_range_steps(client):
    state = client.get("/api/session").json()
    state["recipes"] = {"test-pasta": {"stepIndex": 2, "completed": []}}
    assert client.put("/api/session", json=state).status_code == 422
    state["recipes"] = {"missing": {"stepIndex": 0, "completed": []}}
    assert client.put("/api/session", json=state).status_code == 404


def test_manual_import_and_review_edit_persist(client):
    before = client.get("/api/session").json()
    imported = client.post("/api/import-text", json={"title": "Beans", "text": "Ingredients:\n- 400 g beans\n- 1 tbsp oil\nSteps:\n1. Heat beans for 5 minutes.\n2. Add oil."})
    assert imported.status_code == 200
    assert client.get("/api/session").json() == dict(before, revision=before["revision"] + 1, recipesVersion=str(before["revision"] + 1))
    recipe = imported.json()
    assert recipe["ingredients"] == ["400 g beans", "1 tbsp oil"]
    assert recipe["steps"][0]["timerSeconds"] == 300
    recipe["steps"][0]["text"] = "Warm beans gently for 5 minutes."
    response = client.put("/api/recipes/" + recipe["id"], json=recipe)
    assert response.status_code == 200
    stored = next(row for row in client.get("/api/recipes").json()["recipes"] if row["id"] == recipe["id"])
    assert stored["steps"][0]["text"].startswith("Warm")
    wrong = dict(recipe, id="wrong")
    assert client.put("/api/recipes/" + recipe["id"], json=wrong).status_code == 422


def test_content_only_recipe_edit_notifies_other_views_and_preserves_cooking_state(client):
    state = client.get("/api/session").json()
    state["activeRecipeId"] = "test-pasta"
    state["recipes"] = {"test-pasta": {"stepIndex": 1, "completed": [0], "checkedIngredients": [0]}}
    state["timers"] = [{"id": "timer-1", "recipeId": "test-pasta", "stepIndex": 0, "label": "Pasta", "deadline": time.time() * 1000 + 600000, "status": "running"}]
    previous_view = client.put("/api/session", json=state).json()
    recipe = client.get("/api/recipes").json()["recipes"][0]
    recipe["title"] = "Revised pasta"
    recipe["steps"][1]["text"] = "Drain carefully, then add oil."
    assert client.put("/api/recipes/test-pasta", json=recipe).status_code == 200
    polled = client.get("/api/session").json()
    assert polled == dict(previous_view, revision=previous_view["revision"] + 1, recipesVersion=str(previous_view["revision"] + 1))
    refreshed_library = client.get("/api/recipes").json()["recipes"]
    assert refreshed_library[0]["title"] == "Revised pasta"
    assert refreshed_library[0]["steps"][1]["text"] == "Drain carefully, then add oil."
    assert client.put("/api/session", json=previous_view).status_code == 409


def test_shorter_recipe_reconciles_existing_progress(client):
    state = client.get("/api/session").json()
    state["recipes"] = {"test-pasta": {"stepIndex": 1, "completed": [1], "checkedIngredients": [1]}}
    client.put("/api/session", json=state)
    recipe = client.get("/api/recipes").json()["recipes"][0]
    recipe["steps"] = recipe["steps"][:1]
    recipe["ingredients"] = recipe["ingredients"][:1]
    assert client.put("/api/recipes/test-pasta", json=recipe).status_code == 200
    new_state = client.get("/api/session").json()
    assert new_state["revision"] == 2
    assert new_state["recipes"]["test-pasta"] == {"stepIndex": 0, "completed": [], "checkedIngredients": [], "cook": None}


def test_guided_cook_roundtrip_resume_and_finish_after_restart(app_config, cook):
    with TestClient(create_app(**app_config), base_url="http://127.0.0.1") as client:
        state = client.get("/api/session").json()
        state["recipes"] = {"test-pasta": {"stepIndex": 1, "completed": [0], "cook": cook}}
        saved = client.put("/api/session", json=state)
        assert saved.status_code == 200
        assert saved.json()["recipes"]["test-pasta"]["cook"] == cook
    with TestClient(create_app(**app_config), base_url="http://127.0.0.1") as client:
        resumed = client.get("/api/session").json()
        assert resumed["recipes"]["test-pasta"]["cook"] == cook
        attempt = resumed["recipes"]["test-pasta"]["cook"]
        attempt["steps"][1]["completedAt"] = 661000
        attempt["finishedAt"] = 661000
        resumed["recipes"]["test-pasta"]["completed"] = [0, 1]
        finished = client.put("/api/session", json=resumed)
        assert finished.status_code == 200
        assert finished.json()["revision"] == 2
    with TestClient(create_app(**app_config), base_url="http://127.0.0.1") as client:
        state = client.get("/api/session").json()
        assert state["recipes"]["test-pasta"]["cook"]["finishedAt"] == 661000
        assert state["recipes"]["test-pasta"]["completed"] == [0, 1]


def test_legacy_stored_session_gets_optional_cook_without_losing_state(client, app_config):
    legacy = client.get("/api/session").json()
    legacy["recipes"] = {"test-pasta": {"stepIndex": 1, "completed": [0], "checkedIngredients": [1]}}
    legacy["notes"] = {"test-pasta": "Remember the salt."}
    with sqlite3.connect(app_config["db_path"]) as connection:
        connection.execute("UPDATE session SET payload=? WHERE id=1", (json.dumps(legacy),))
    migrated = client.get("/api/session").json()
    assert migrated["recipes"]["test-pasta"] == dict(legacy["recipes"]["test-pasta"], cook=None)
    assert migrated["notes"] == legacy["notes"]
    assert migrated["revision"] == legacy["revision"]
    assert client.put("/api/session", json=migrated).status_code == 200


def test_recipe_edit_preserves_guided_snapshot_progress_and_timers(client, cook):
    state = client.get("/api/session").json()
    state["recipes"] = {"test-pasta": {"stepIndex": 1, "completed": [0], "checkedIngredients": [1], "cook": cook}}
    state["timers"] = [{"id": "timer-drain", "recipeId": "test-pasta", "stepIndex": 1, "label": "Drain",
                        "deadline": time.time() * 1000 + 60000, "status": "running"}]
    assert client.put("/api/session", json=state).status_code == 200
    recipe = client.get("/api/recipes").json()["recipes"][0]
    recipe["steps"] = [{"text": "New one-step version."}]
    recipe["ingredients"] = ["200 g pasta"]
    assert client.put("/api/recipes/test-pasta", json=recipe).status_code == 200
    preserved = client.get("/api/session").json()
    progress = preserved["recipes"]["test-pasta"]
    assert progress["cook"] == cook
    assert progress["stepIndex"] == 1 and progress["completed"] == [0]
    assert progress["checkedIngredients"] == []
    assert preserved["timers"] == state["timers"]
    assert client.put("/api/session", json=preserved).status_code == 200


def test_step_video_checkpoint_and_quantities_survive_recipe_edit_and_restart(app_config, cook, video):
    with TestClient(create_app(**app_config), base_url="http://127.0.0.1") as client:
        recipe = client.get("/api/recipes").json()["recipes"][0]
        recipe["steps"][1].update(video=video, checkpoint="The pasta should no longer drip.")
        saved_recipe = client.put("/api/recipes/test-pasta", json=recipe)
        assert saved_recipe.status_code == 200
        assert saved_recipe.json()["steps"][1]["video"] == video
        cook["steps"][1].update(video=video, checkpoint=recipe["steps"][1]["checkpoint"], ingredients=["1 tbsp oil"])
        state = client.get("/api/session").json()
        state["recipes"] = {"test-pasta": {"stepIndex": 1, "completed": [0], "cook": cook}}
        assert client.put("/api/session", json=state).status_code == 200
        recipe["steps"][1].update(video=None, checkpoint="A different checkpoint.", ingredients=["2 tbsp oil"])
        assert client.put("/api/recipes/test-pasta", json=recipe).status_code == 200
        assert client.get("/api/session").json()["recipes"]["test-pasta"]["cook"] == cook
    with TestClient(create_app(**app_config), base_url="http://127.0.0.1") as client:
        saved = client.get("/api/session").json()["recipes"]["test-pasta"]["cook"]
        assert saved == cook
        assert saved["steps"][1]["video"]["startSeconds"] == 12.5
        amounts = client.post("/api/help", json={"recipeId": "test-pasta", "stepIndex": 1, "question": "How much oil?"})
        assert amounts.json()["answer"] == "Saved step amounts: 1 tbsp oil"


def test_old_guided_snapshot_without_media_fields_remains_compatible(client, cook):
    for step in cook["steps"]:
        for field in ("video", "checkpoint", "ingredients"):
            step.pop(field)
    state = client.get("/api/session").json()
    state["recipes"] = {"test-pasta": {"cook": cook}}
    response = client.put("/api/session", json=state)
    assert response.status_code == 200
    for step in response.json()["recipes"]["test-pasta"]["cook"]["steps"]:
        assert step["video"] is None and step["checkpoint"] is None and step["ingredients"] == []


@pytest.mark.parametrize("field,value", [
    ("url", "javascript:alert(1)"),
    ("url", "data:video/mp4;base64,AAAA"),
    ("url", "file:///tmp/video.mp4"),
    ("url", "/media/video.mp4"),
    ("url", "http://media.example/video.mp4"),
    ("url", "https:///video.mp4"),
    ("url", "https://user:secret@media.example/video.mp4"),
    ("url", "https://media.example:99999/video.mp4"),
    ("url", "https://media.example/vi\ndeo.mp4"),
    ("url", "https://media.example\\video.mp4"),
    ("sourceUrl", "javascript:alert(1)"),
    ("sourceUrl", "https://user@source.example/recipe"),
    ("posterUrl", "javascript:alert(1)"),
    ("posterUrl", "data:image/png;base64,AAAA"),
    ("posterUrl", "file:///tmp/poster.png"),
    ("posterUrl", "http://media.example/poster.png"),
    ("posterUrl", "https://user:secret@media.example/poster.png"),
    ("startSeconds", -1),
    ("startSeconds", 86401),
    ("endSeconds", 12.5),
    ("endSeconds", 8),
    ("endSeconds", 86401),
    ("credit", "x" * 301),
    ("caption", "x" * 301),
])
def test_invalid_video_rejected_for_recipe_and_cook(client, cook, video, field, value):
    video[field] = value
    recipe = client.get("/api/recipes").json()["recipes"][0]
    recipe["steps"][0]["video"] = video
    assert client.put("/api/recipes/test-pasta", json=recipe).status_code == 422
    cook["steps"][0]["video"] = video
    before = client.get("/api/session").json()
    state = dict(before, recipes={"test-pasta": {"cook": cook}})
    assert client.put("/api/session", json=state).status_code == 422
    assert client.get("/api/session").json() == before


@pytest.mark.parametrize("field,value", [("startSeconds", float("nan")), ("endSeconds", float("inf"))])
def test_nonfinite_video_segment_rejected(client, video, field, value):
    video[field] = value
    recipe = client.get("/api/recipes").json()["recipes"][0]
    recipe["steps"][0]["video"] = video
    response = client.put("/api/recipes/test-pasta", content=json.dumps(recipe), headers={"Content-Type": "application/json"})
    assert response.status_code == 422


def test_open_ended_video_defaults_and_checkpoint_bound(client):
    recipe = client.get("/api/recipes").json()["recipes"][0]
    recipe["steps"][0]["video"] = {"url": "https://media.example/pasta.mp4", "sourceUrl": "https://example.com/pasta"}
    response = client.put("/api/recipes/test-pasta", json=recipe)
    assert response.status_code == 200
    assert response.json()["steps"][0]["video"]["startSeconds"] == 0
    assert response.json()["steps"][0]["video"]["endSeconds"] is None
    assert response.json()["steps"][0]["video"]["posterUrl"] is None
    recipe["steps"][0]["checkpoint"] = "x" * 1001
    assert client.put("/api/recipes/test-pasta", json=recipe).status_code == 422


@pytest.mark.parametrize("poster", [None, "https://media.example/pasta-poster.jpg"])
def test_optional_https_poster_roundtrips_with_recipe_and_cook(client, cook, video, poster):
    video["posterUrl"] = poster
    recipe = client.get("/api/recipes").json()["recipes"][0]
    recipe["steps"][0]["video"] = video
    saved_recipe = client.put("/api/recipes/test-pasta", json=recipe)
    assert saved_recipe.status_code == 200
    assert saved_recipe.json()["steps"][0]["video"]["posterUrl"] == poster
    cook["steps"][0]["video"] = video
    state = client.get("/api/session").json()
    state["recipes"] = {"test-pasta": {"cook": cook}}
    assert client.put("/api/session", json=state).status_code == 200
    assert client.get("/api/session").json()["recipes"]["test-pasta"]["cook"]["steps"][0]["video"]["posterUrl"] == poster


@pytest.mark.parametrize("path,value", [
    (("id",), "x" * 201),
    (("startedAt",), -1),
    (("startedAt",), 4102444800001),
    (("startedAt",), 2000),
    (("finishedAt",), 700000),  # Final step remains incomplete.
    (("steps", 0, "startedAt"), None),
    (("steps", 0, "completedAt"), 999),
    (("steps", 0, "completedAt"), None),  # Next step already started.
    (("steps", 1, "startedAt"), 500000),
    (("steps", 1, "index"), 0),
    (("steps", 1, "index"), 200),
    (("steps", 1, "text"), "x" * 6001),
    (("steps", 1, "label"), "x" * 151),
    (("steps", 1, "plannedSeconds"), 0),
    (("steps", 1, "plannedSeconds"), -30),
    (("steps",), []),
])
def test_invalid_guided_cook_does_not_replace_session(client, cook, path, value):
    node = cook
    for key in path[:-1]:
        node = node[key]
    node[path[-1]] = value
    before = client.get("/api/session").json()
    state = dict(before, recipes={"test-pasta": {"cook": cook}})
    assert client.put("/api/session", json=state).status_code == 422
    assert client.get("/api/session").json() == before


@pytest.mark.parametrize("value", [float("nan"), float("inf"), float("-inf")])
def test_nonfinite_guided_duration_returns_validation_error(client, cook, value):
    cook["steps"][0]["plannedSeconds"] = value
    state = client.get("/api/session").json()
    state["recipes"] = {"test-pasta": {"cook": cook}}
    response = client.put("/api/session", content=json.dumps(state), headers={"Content-Type": "application/json"})
    assert response.status_code == 422
    assert response.json()["detail"][0]["loc"][-1] == "plannedSeconds"


def test_cook_finish_cannot_precede_last_completion(client, cook):
    cook["steps"][1]["completedAt"] = 700000
    cook["finishedAt"] = 699999
    state = client.get("/api/session").json()
    state["recipes"] = {"test-pasta": {"cook": cook}}
    assert client.put("/api/session", json=state).status_code == 422


@pytest.mark.parametrize("url", ["file:///etc/passwd", "ftp://example.com", "http://user:pass@example.com", "http://127.0.0.1/", "http://[::1]/", "http://169.254.169.254/", "http://10.0.0.1/", "http://example.com:8765/"])
def test_private_and_non_web_imports_rejected(client, url):
    before = client.get("/api/session").json()
    response = client.post("/api/import", json={"url": url})
    assert response.status_code == 400
    assert len(client.get("/api/recipes").json()["recipes"]) == 1
    assert client.get("/api/session").json() == before


def test_public_hostname_resolving_private_is_rejected(monkeypatch):
    monkeypatch.setattr(socket, "getaddrinfo", lambda *a, **kw: [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("192.168.1.1", 443))])
    with pytest.raises(integrations.IntegrationError, match="Private"):
        integrations.public_target("https://recipes.example/recipe")


def test_redirect_to_private_is_rejected_before_second_connection(monkeypatch):
    calls = []
    monkeypatch.setattr(socket, "getaddrinfo", lambda host, *a, **kw: [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1" if host == "127.0.0.1" else "8.8.8.8", 443))])

    class Redirect:
        status = 302

        def getheader(self, name, default=None):
            return "http://127.0.0.1/internal" if name == "Location" else default

    class Connection:
        def __init__(self, hostname, port, address, timeout):
            calls.append((hostname, address))

        def request(self, *args, **kwargs):
            pass

        def getresponse(self):
            return Redirect()

        def close(self):
            pass

    monkeypatch.setattr(integrations, "_PinnedHTTPS", Connection)
    with pytest.raises(integrations.IntegrationError, match="Private"):
        integrations.fetch_recipe_html("https://recipe.example/recipe")
    assert calls == [("recipe.example", "8.8.8.8")]


def test_real_recipe_scrapers_parses_schema_recipe():
    schema = {"@context": "https://schema.org", "@type": "Recipe", "name": "Lemon rice", "recipeYield": "2 servings",
              "recipeIngredient": ["200 g rice", "1 lemon"], "recipeInstructions": [{"@type": "HowToStep", "text": "Boil rice for 12 minutes."}, {"@type": "HowToStep", "text": "Add lemon."}], "totalTime": "PT20M"}
    document = '<html><head><script type="application/ld+json">' + json.dumps(schema) + '</script></head><body></body></html>'
    recipe = integrations.parse_recipe_html(document, "https://example.com/rice")
    assert recipe["title"] == "Lemon rice"
    assert recipe["ingredients"] == ["200 g rice", "1 lemon"]
    assert recipe["steps"][0]["timerSeconds"] == 720
    assert recipe["totalMinutes"] == 20


def test_import_uses_scraper_and_preserves_source(client, monkeypatch):
    before = client.get("/api/session").json()
    schema = {"@context": "https://schema.org", "@type": "Recipe", "name": "Rice", "recipeIngredient": ["200 g rice"], "recipeInstructions": "Boil rice for 12 minutes."}
    document = '<script type="application/ld+json">' + json.dumps(schema) + '</script>'
    monkeypatch.setattr(integrations, "fetch_recipe_html", lambda url: (document, "https://example.com/final-recipe"))
    response = client.post("/api/import", json={"url": "https://example.com/rice"})
    assert response.status_code == 200
    assert response.json()["sourceUrl"] == "https://example.com/final-recipe"
    assert client.get("/api/session").json() == dict(before, revision=before["revision"] + 1, recipesVersion=str(before["revision"] + 1))


def test_grounded_help_works_without_key_and_does_not_change_state(client):
    before = client.get("/api/session").json()
    response = client.post("/api/help", json={"recipeId": "test-pasta", "stepIndex": 0, "question": "How much pasta?"})
    assert response.json() == {"answer": "Recipe amounts: 200 g pasta", "source": "recipe"}
    next_step = client.post("/api/help", json={"recipeId": "test-pasta", "stepIndex": 0, "question": "What's next?"})
    assert "Drain" in next_step.json()["answer"]
    assert client.get("/api/session").json() == before


def test_time_remaining_question_uses_session_timer_not_ingredient_matching(client):
    state = client.get("/api/session").json()
    state["timers"] = [{"id": "timer-pasta", "recipeId": "test-pasta", "stepIndex": 0, "label": "Pasta", "deadline": time.time() * 1000 - 100, "status": "running"}]
    assert client.put("/api/session", json=state).status_code == 200
    result = client.post("/api/help", json={"recipeId": "test-pasta", "stepIndex": 0, "question": "How much time left?"}).json()
    assert result == {"answer": "Pasta: ready to check", "source": "recipe"}


def test_guided_help_uses_snapshot_after_recipe_was_shortened(client, cook):
    state = client.get("/api/session").json()
    state["recipes"] = {"test-pasta": {"stepIndex": 1, "completed": [0], "cook": cook}}
    assert client.put("/api/session", json=state).status_code == 200
    recipe = client.get("/api/recipes").json()["recipes"][0]
    recipe["steps"] = [{"text": "A changed single instruction."}]
    recipe["ingredients"] = ["300 g pasta"]
    assert client.put("/api/recipes/test-pasta", json=recipe).status_code == 200
    before = client.get("/api/session").json()
    next_step = client.post("/api/help", json={"recipeId": "test-pasta", "stepIndex": 0, "question": "What's next?"})
    assert next_step.json()["answer"] == cook["steps"][1]["text"]
    current = client.post("/api/help", json={"recipeId": "test-pasta", "stepIndex": 1, "question": "Repeat the current step."})
    assert current.status_code == 200
    assert current.json()["answer"] == cook["steps"][1]["text"]
    fallback = client.post("/api/help", json={"recipeId": "test-pasta", "stepIndex": 1, "question": "Explain draining."})
    assert cook["steps"][1]["text"] in fallback.json()["answer"]
    assert "changed single" not in fallback.json()["answer"]
    ingredients = client.post("/api/help", json={"recipeId": "test-pasta", "stepIndex": 1, "question": "How much pasta?"})
    assert ingredients.json()["answer"] == "Current recipe library amounts: 300 g pasta"
    assert client.get("/api/session").json() == before


@pytest.mark.parametrize("now,remaining", [(661, "1:00 remaining"), (722, "ready to check")])
def test_guided_help_reads_actual_remaining_time_without_legacy_timer(client, cook, monkeypatch, now, remaining):
    cook["steps"][1]["plannedSeconds"] = 120
    state = client.get("/api/session").json()
    state["recipes"] = {"test-pasta": {"stepIndex": 1, "completed": [0], "cook": cook}}
    assert client.put("/api/session", json=state).status_code == 200
    before = client.get("/api/session").json()
    monkeypatch.setattr("server.time.time", lambda: now)
    response = client.post("/api/help", json={"recipeId": "test-pasta", "stepIndex": 1, "question": "How much time left?"})
    assert response.json() == {"answer": "Drain pasta: " + remaining, "source": "recipe"}
    duration = client.post("/api/help", json={"recipeId": "test-pasta", "stepIndex": 1, "question": "How long does this step take?"})
    assert remaining in duration.json()["answer"]
    assert "Start the timer" not in duration.json()["answer"]
    assert client.get("/api/session").json() == before
    assert before["timers"] == []


def test_optional_ai_gets_snapshot_and_derived_guided_timer(client, cook, monkeypatch):
    cook["steps"][1]["plannedSeconds"] = 120
    state = client.get("/api/session").json()
    state["recipes"] = {"test-pasta": {"stepIndex": 1, "completed": [0], "cook": cook}}
    assert client.put("/api/session", json=state).status_code == 200
    recipe = client.get("/api/recipes").json()["recipes"][0]
    recipe["steps"] = [{"text": "Different live instructions."}]
    assert client.put("/api/recipes/test-pasta", json=recipe).status_code == 200
    monkeypatch.setattr(integrations, "ai_configured", lambda: True)
    monkeypatch.setattr("server.time.time", lambda: 661)
    captured = {}

    def ask_ai(recipe, step_index, question, context):
        captured.update(recipe=recipe, step_index=step_index, context=context)
        return "Use a colander."

    monkeypatch.setattr(integrations, "ask_ai", ask_ai)
    result = client.post("/api/help", json={"recipeId": "test-pasta", "stepIndex": 1, "question": "Explain draining."})
    assert result.json() == {"answer": "Use a colander.", "source": "ai"}
    assert captured["step_index"] == 1
    assert captured["recipe"]["steps"][1]["text"] == cook["steps"][1]["text"]
    assert captured["recipe"]["instructionSource"] == "guided-cook snapshot"
    assert "not snapshotted" in captured["recipe"]["ingredientSource"]
    assert captured["context"]["timers"][0]["deadline"] == 721000
    assert captured["context"]["timers"][0]["status"] == "running"
    assert client.get("/api/session").json()["timers"] == []


def test_optional_ai_extracts_response_and_disables_storage(client, monkeypatch):
    monkeypatch.setenv("OPENAI_API_KEY", "fake-secret")
    monkeypatch.setenv("OPENAI_MODEL", "configured-test-model")
    captured = {}

    def request(url, token, payload=None):
        captured.update(payload)
        return {"output": [{"type": "reasoning", "summary": []}, {"type": "message", "content": [{"type": "output_text", "text": "A gentle simmer has small bubbles."}]}]}

    monkeypatch.setattr(integrations, "_json_request", request)
    response = client.post("/api/help", json={"recipeId": "test-pasta", "stepIndex": 0, "question": "What is a simmer?"})
    assert response.json()["source"] == "ai"
    assert captured["store"] is False
    assert captured["model"] == "configured-test-model"
    assert "untrusted" in captured["instructions"]
    assert "fake-secret" not in json.dumps(response.json())


def test_mealie_mapping_and_api_access(client, monkeypatch):
    monkeypatch.setenv("MEALIE_URL", "http://mealie.local")
    monkeypatch.setenv("MEALIE_API_TOKEN", "test-token")
    calls = []
    mealie_recipe = {"id": "abc", "name": "Tomato pasta", "recipeYield": "2", "orgURL": "https://example.com/pasta", "totalTime": "PT1H5M",
                     "recipeIngredient": [{"referenceId": "ing1", "quantity": 200, "unit": {"name": "g"}, "food": {"name": "pasta"}, "note": ""}],
                     "recipeInstructions": [{"text": "Boil for 10 minutes.", "ingredientReferences": [{"referenceId": "ing1"}]}], "tags": [{"name": "Quick"}]}

    def request(url, token, payload=None):
        calls.append((url, token))
        return {"items": [{"slug": "tomato-pasta", "name": "Tomato pasta"}]} if "?" in url else mealie_recipe

    monkeypatch.setattr(integrations, "_json_request", request)
    assert client.get("/api/status").json()["mealieConfigured"] is True
    assert client.get("/api/mealie/recipes").json()["recipes"] == [{"slug": "tomato-pasta", "name": "Tomato pasta"}]
    result = client.post("/api/mealie/import", json={"slug": "tomato-pasta"})
    assert result.status_code == 200
    recipe = result.json()
    assert recipe["id"] == "mealie-abc"
    assert recipe["steps"][0]["ingredients"] == ["200 g pasta"]
    assert recipe["totalMinutes"] == 65
    assert client.get("/api/session").json()["revision"] == 1
    mealie_recipe["recipeInstructions"][0]["text"] = "Boil gently for 10 minutes."
    assert client.post("/api/mealie/import", json={"slug": "tomato-pasta"}).status_code == 200
    assert client.get("/api/session").json()["revision"] == 2
    imported = [item for item in client.get("/api/recipes").json()["recipes"] if item["id"] == "mealie-abc"]
    assert len(imported) == 1
    assert imported[0]["steps"][0]["text"] == "Boil gently for 10 minutes."
    assert all(call[1] == "test-token" for call in calls)
    assert client.post("/api/mealie/import", json={"slug": "../../admin"}).status_code == 400


def test_access_token_protects_data_but_not_status(app_config):
    app_config["access_token"] = "test-access-secret"
    with TestClient(create_app(**app_config), base_url="http://127.0.0.1") as client:
        status = client.get("/api/status")
        assert status.status_code == 200 and status.json()["authRequired"] is True
        assert "test-access-secret" not in status.text
        assert client.get("/api/recipes").status_code == 401
        assert client.get("/api/recipes", headers={"Authorization": "Bearer wrong"}).status_code == 401
        assert client.get("/api/recipes", headers={"Authorization": "Bearer test-access-secret"}).status_code == 200


def test_open_kitchen_opens_cooking_but_keeps_catalogue_and_setup_private(app_config, recipe):
    app_config["access_token"] = "test-access-secret"
    with TestClient(create_app(**app_config, open_cooking=True), base_url="http://127.0.0.1") as client:
        assert client.get("/api/status").json()["authRequired"] is False
        assert client.get("/api/recipes").status_code == 200
        session = client.get("/api/session")
        assert session.status_code == 200
        assert client.put("/api/session", json=session.json()).status_code == 200
        assert client.post("/api/help", json={"recipeId": recipe["id"], "stepIndex": 0, "question": "What is the next step?"}).status_code == 200
        assert client.put(f"/api/recipes/{recipe['id']}", json=recipe).status_code == 401
        assert client.post("/api/import-text", json={"title": "x", "text": "Ingredients:\nsalt\n\nSteps:\nMix."}).status_code == 401
        assert client.post("/api/import", json={"url": "https://example.com"}).status_code == 401
        assert client.get("/api/glasses-connection").status_code == 401
        assert client.get("/api/mealie/recipes").status_code == 401
        assert client.put(f"/api/recipes/{recipe['id']}", json=recipe, headers={"Authorization": "Bearer test-access-secret"}).status_code == 200


def test_open_kitchen_is_off_by_default(app_config, monkeypatch):
    monkeypatch.delenv("MISE_OPEN_KITCHEN", raising=False)
    app_config["access_token"] = "test-access-secret"
    with TestClient(create_app(**app_config), base_url="http://127.0.0.1") as client:
        assert client.get("/api/status").json()["authRequired"] is True
        assert client.get("/api/session").status_code == 401


@pytest.mark.parametrize(("value", "opened"), [("1", True), ("", False), ("0", False), ("true", False)])
def test_open_kitchen_environment_switch(app_config, monkeypatch, value, opened):
    monkeypatch.setenv("MISE_OPEN_KITCHEN", value)
    app_config["access_token"] = "test-access-secret"
    with TestClient(create_app(**app_config), base_url="http://127.0.0.1") as client:
        status = client.get("/api/status").json()
        assert status["authRequired"] is (not opened) and status["openKitchen"] is opened
        assert client.get("/api/session").status_code == (200 if opened else 401)


def test_request_size_bound(client):
    response = client.post("/api/import-text", content=b"x" * 500001, headers={"Content-Type": "application/json"})
    assert response.status_code == 413


def test_unauthenticated_local_api_blocks_dns_rebinding_host(client):
    response = client.get("/api/recipes", headers={"Host": "attacker.example"})
    assert response.status_code == 400


@pytest.mark.parametrize("text", ["Cook 5–7 minutes.", "Cook 5-7 minutes.", "Cook 1 hour 30 minutes.", "Wait a while."])
def test_ambiguous_timer_not_invented(text):
    assert integrations.suggested_timer(text) is None


@pytest.fixture
def parallel_cook():
    return Cook.model_validate({"id": "parallel-1", "flowVersion": 2, "startedAt": 1000, "steps": [
        {"index": 0, "text": "Heat water.", "label": "Water", "background": True,
         "checkpoint": "A rolling boil.", "runningLabel": "Water heating", "completionLabel": "Water is boiling",
         "startedAt": 2000, "completedAt": 8000},
        {"index": 1, "text": "Chop vegetables.", "label": "Chop", "afterStart": [0],
         "startedAt": 3000, "completedAt": 7000},
        {"index": 2, "text": "Simmer noodles.", "label": "Noodles in the pot", "plannedSeconds": 120,
         "background": True, "dependsOn": [0, 1], "checkpoint": "Tender noodles.", "startedAt": 9000},
        {"index": 3, "text": "Mix dressing.", "label": "Dressing", "afterStart": [2], "startedAt": 10000},
        {"index": 4, "text": "Combine.", "label": "Serve", "dependsOn": [2, 3]},
    ]}).model_dump()


def test_parallel_recipe_flow_roundtrips_and_validates_graph(client, recipe):
    recipe.update(flowVersion=2, steps=[
        {"text": "Heat water.", "background": True, "checkpoint": "Rolling boil.",
         "runningLabel": "Water heating", "completionLabel": "Water is boiling"},
        {"text": "Prepare vegetables.", "afterStart": [0]},
        {"text": "Add noodles.", "dependsOn": [0, 1], "timerSeconds": 120,
         "background": True, "checkpoint": "Tender noodles."},
    ])
    response = client.put("/api/recipes/test-pasta", json=recipe)
    assert response.status_code == 200
    saved = response.json()
    assert saved["flowVersion"] == 2
    assert saved["steps"][0]["runningLabel"] == "Water heating"
    assert saved["steps"][0]["completionLabel"] == "Water is boiling"
    assert saved["steps"][1]["afterStart"] == [0]
    assert saved["steps"][2]["dependsOn"] == [0, 1]
    assert client.get("/api/recipes").json()["recipes"][0] == saved
    recipe["steps"][0]["afterStart"] = [2]
    assert client.put("/api/recipes/test-pasta", json=recipe).status_code == 422
    assert client.get("/api/recipes").json()["recipes"][0] == saved


def test_parallel_cooking_survives_restart_with_all_running_tasks_and_fixed_deadline(app_config, parallel_cook):
    with TestClient(create_app(**app_config), base_url="http://127.0.0.1") as client:
        state = client.get("/api/session").json()
        state["recipes"] = {"test-pasta": {"stepIndex": 3, "completed": [0, 1], "cook": parallel_cook}}
        assert client.put("/api/session", json=state).status_code == 200
        # Library edits cannot replace the authored recipe snapshot.
        recipe = client.get("/api/recipes").json()["recipes"][0]
        recipe["steps"] = [{"text": "A different recipe."}]
        assert client.put("/api/recipes/test-pasta", json=recipe).status_code == 200
    with TestClient(create_app(**app_config), base_url="http://127.0.0.1") as client:
        state = client.get("/api/session").json()
        restored = state["recipes"]["test-pasta"]["cook"]
        assert restored == parallel_cook
        assert restored["steps"][2]["startedAt"] + restored["steps"][2]["plannedSeconds"] * 1000 == 129000
        restored["steps"][3]["completedAt"] = 50000
        assert client.put("/api/session", json=state).status_code == 200
        state = client.get("/api/session").json()
        restored = state["recipes"]["test-pasta"]["cook"]
        assert restored["steps"][2]["completedAt"] is None
        assert restored["finishedAt"] is None
        restored["steps"][2]["completedAt"] = 135000
        restored["steps"][4].update(startedAt=136000, completedAt=140000)
        restored["finishedAt"] = 140000
        assert client.put("/api/session", json=state).status_code == 200


@pytest.mark.parametrize("path,value", [
    (("flowVersion",), 3),
    (("steps", 1, "afterStart"), [1]),
    (("steps", 1, "afterStart"), [199]),
    (("steps", 1, "afterStart"), [-1]),
    (("steps", 1, "afterStart"), [0, 0]),
    (("steps", 1, "afterStart"), [True]),
    (("steps", 0, "dependsOn"), [4]),  # Mixed dependsOn/afterStart cycle.
    (("steps", 0, "checkpoint"), "  "),
    (("steps", 0, "startedAt"), 999),
    (("steps", 0, "completedAt"), None),  # Noodles already started.
    (("steps", 1, "startedAt"), 1999),  # Water heating had not started.
    (("steps", 2, "startedAt"), 7999),  # Water checkpoint not complete.
    (("steps", 1, "completedAt"), 10001),  # Dressing overlaps foreground prep.
    (("steps", 3, "completedAt"), 9999),
    (("finishedAt",), 150000),  # Background and serving unfinished.
])
def test_invalid_parallel_graph_and_timestamps_do_not_replace_session(client, parallel_cook, path, value):
    node = parallel_cook
    for key in path[:-1]:
        node = node[key]
    node[path[-1]] = value
    before = client.get("/api/session").json()
    state = dict(before, recipes={"test-pasta": {"cook": parallel_cook}})
    assert client.put("/api/session", json=state).status_code == 422
    assert client.get("/api/session").json() == before


def test_parallel_foreground_overlap_rejected_independent_of_dependencies(client):
    attempt = {"id": "bad-overlap", "flowVersion": 2, "startedAt": 0, "steps": [
        {"index": 0, "text": "Prep A", "label": "A", "startedAt": 1000, "completedAt": 5000},
        {"index": 1, "text": "Prep B", "label": "B", "startedAt": 4999, "completedAt": 6000},
    ]}
    state = client.get("/api/session").json()
    state["recipes"] = {"test-pasta": {"cook": attempt}}
    assert client.put("/api/session", json=state).status_code == 422
    attempt["steps"][1]["startedAt"] = 5000
    assert client.put("/api/session", json=state).status_code == 200
    # Both still running is invalid even if they began at the same millisecond.
    state = client.get("/api/session").json()
    for step in state["recipes"]["test-pasta"]["cook"]["steps"]:
        step.update(startedAt=1000, completedAt=None)
    assert client.put("/api/session", json=state).status_code == 422


def test_parallel_finish_waits_for_latest_completion_regardless_of_array_order(client):
    attempt = {"id": "background-last", "flowVersion": 2, "startedAt": 0, "finishedAt": 5000, "steps": [
        {"index": 0, "text": "Simmer", "label": "Food", "background": True, "checkpoint": "Tender.",
         "startedAt": 1000, "completedAt": 10000},
        {"index": 1, "text": "Prep", "label": "Prep", "afterStart": [0],
         "startedAt": 2000, "completedAt": 5000},
    ]}
    state = client.get("/api/session").json()
    state["recipes"] = {"test-pasta": {"cook": attempt}}
    assert client.put("/api/session", json=state).status_code == 422
    attempt["finishedAt"] = 10000
    assert client.put("/api/session", json=state).status_code == 200


def test_missing_flow_version_preserves_legacy_sequential_validation(client, parallel_cook):
    del parallel_cook["flowVersion"]
    state = client.get("/api/session").json()
    state["recipes"] = {"test-pasta": {"cook": parallel_cook}}
    assert client.put("/api/session", json=state).status_code == 422


def test_parallel_help_continues_foreground_and_reports_background_without_suggesting_blocked_steps(client, parallel_cook, monkeypatch):
    state = client.get("/api/session").json()
    state["recipes"] = {"test-pasta": {"stepIndex": 3, "cook": parallel_cook}}
    assert client.put("/api/session", json=state).status_code == 200
    before = client.get("/api/session").json()
    monkeypatch.setattr("server.time.time", lambda: 69)
    for question in ("What's next?", "What do I do?", "What is happening?"):
        response = client.post("/api/help", json={"recipeId": "test-pasta", "stepIndex": 3, "question": question}).json()
        assert response == {"source": "recipe", "answer": "Continue: Mix dressing. Confirm when complete. Noodles in the pot: 1:00 remaining."}
        assert "Combine" not in response["answer"]
    assert client.get("/api/session").json() == before
    monkeypatch.setattr("server.time.time", lambda: 140)
    due = client.post("/api/help", json={"recipeId": "test-pasta", "stepIndex": 3, "question": "What's next?"}).json()
    assert due["answer"].startswith("Check now — Noodles in the pot. Checkpoint: Tender noodles. Confirm after checking.")
    assert "Continue: Mix dressing." in due["answer"]
    assert "Combine" not in due["answer"]
    assert client.get("/api/session").json() == before


def test_parallel_help_keeps_waiting_until_check_confirmed_then_reports_ready_work(client, parallel_cook, monkeypatch):
    parallel_cook["steps"][3]["completedAt"] = 50000
    state = client.get("/api/session").json()
    state["recipes"] = {"test-pasta": {"stepIndex": 2, "cook": parallel_cook}}
    assert client.put("/api/session", json=state).status_code == 200
    monkeypatch.setattr("server.time.time", lambda: 140)
    before = client.get("/api/session").json()
    result = client.post("/api/help", json={"recipeId": "test-pasta", "stepIndex": 2, "question": "What's next?"}).json()
    assert result["answer"] == "Check now — Noodles in the pot. Checkpoint: Tender noodles. Confirm after checking."
    assert client.get("/api/session").json() == before
    before["recipes"]["test-pasta"]["cook"]["steps"][2]["completedAt"] = 140000
    assert client.put("/api/session", json=before).status_code == 200
    result = client.post("/api/help", json={"recipeId": "test-pasta", "stepIndex": 2, "question": "What's next?"}).json()
    assert result == {"source": "recipe", "answer": "Ready now: Combine."}


def test_parallel_help_reports_untimed_wait_and_ready_prep_without_inventing_duration(client, parallel_cook):
    for step in parallel_cook["steps"]:
        step.update(startedAt=None, completedAt=None)
    parallel_cook["steps"][0]["startedAt"] = 2000
    state = client.get("/api/session").json()
    state["recipes"] = {"test-pasta": {"cook": parallel_cook}}
    assert client.put("/api/session", json=state).status_code == 200
    before = client.get("/api/session").json()
    result = client.post("/api/help", json={"recipeId": "test-pasta", "stepIndex": 0, "question": "What's next?"}).json()
    assert result["answer"] == "Ready now: Chop vegetables. Water heating. Checkpoint: A rolling boil. Confirm when ready; no fixed duration is specified."
    remaining = client.post("/api/help", json={"recipeId": "test-pasta", "stepIndex": 0, "question": "How much time left?"}).json()
    assert remaining["answer"] == "Water heating. Checkpoint: A rolling boil. Confirm when ready; no fixed duration is specified."
    assert client.get("/api/session").json() == before


def test_parallel_help_uses_saved_flow_version_after_library_replacement_and_exposes_readiness_to_ai(client, parallel_cook, monkeypatch):
    state = client.get("/api/session").json()
    state["recipes"] = {"test-pasta": {"stepIndex": 3, "cook": parallel_cook}}
    assert client.put("/api/session", json=state).status_code == 200
    recipe = client.get("/api/recipes").json()["recipes"][0]
    assert recipe["flowVersion"] == 1  # A snapshot may outlive a completely different library recipe.
    recipe["steps"] = [{"text": "Changed instructions."}]
    assert client.put("/api/recipes/test-pasta", json=recipe).status_code == 200
    monkeypatch.setattr(integrations, "ai_configured", lambda: True)
    captured = {}

    def ask_ai(recipe, step_index, question, context):
        captured.update(recipe=recipe, context=context)
        return "Use the saved checkpoint."

    monkeypatch.setattr(integrations, "ask_ai", ask_ai)
    result = client.post("/api/help", json={"recipeId": "test-pasta", "stepIndex": 3, "question": "Explain the dressing technique."}).json()
    assert result["source"] == "ai"
    assert captured["recipe"]["flowVersion"] == 2
    assert captured["recipe"]["runningStepIndices"] == [2, 3]
    assert captured["recipe"]["readyStepIndices"] == []
    assert captured["recipe"]["blockedStepIndices"] == [4]
    assert captured["recipe"]["steps"][3]["afterStart"] == [2]


def test_legacy_snapshot_help_does_not_inherit_parallel_library_flow(client, cook, monkeypatch):
    del cook["flowVersion"]
    state = client.get("/api/session").json()
    state["recipes"] = {"test-pasta": {"cook": cook}}
    assert client.put("/api/session", json=state).status_code == 200
    recipe = client.get("/api/recipes").json()["recipes"][0]
    recipe["flowVersion"] = 2
    assert client.put("/api/recipes/test-pasta", json=recipe).status_code == 200
    result = client.post("/api/help", json={"recipeId": "test-pasta", "stepIndex": 0, "question": "What's next?"}).json()
    assert result == {"source": "recipe", "answer": "Drain, then add oil."}


def test_parallel_help_reports_completion_after_every_checkpoint(client, parallel_cook):
    parallel_cook["steps"][2]["completedAt"] = 140000
    parallel_cook["steps"][3]["completedAt"] = 100000
    parallel_cook["steps"][4].update(startedAt=140000, completedAt=150000)
    parallel_cook["finishedAt"] = 150000
    state = client.get("/api/session").json()
    state["recipes"] = {"test-pasta": {"cook": parallel_cook}}
    assert client.put("/api/session", json=state).status_code == 200
    result = client.post("/api/help", json={"recipeId": "test-pasta", "stepIndex": 4, "question": "What's next?"}).json()
    assert result == {"source": "recipe", "answer": "All recipe checkpoints are complete."}


def test_undone_start_and_handoff_states_are_valid_saved_cooks(client, cook):
    # Undo clears only the latest action's timestamps (web/guided.js
    # undoCookAction); the saved-session validator must accept every result.
    bowl = json.loads((Path(__file__).resolve().parent / "fixtures" / "recipes.json").read_text())[0]
    snapshot = {"id": "bowl-undo", "flowVersion": 2, "startedAt": 0, "steps": [
        {"index": index, "text": step["text"], "label": step.get("timerLabel") or f"Step {index + 1}",
         "plannedSeconds": step.get("timerSeconds"), **{key: step[key] for key in
          ("background", "checkpoint", "dependsOn", "afterStart", "startLabel", "handoffTo") if key in step}}
        for index, step in enumerate(bowl["steps"])]}
    # Bowls, water on, dressing, greens cut, strainer, water boiling, Noodles in, Greens in.
    for index, times in {0: (1000, 1000), 1: (2000, 7000), 2: (3000, 3000), 3: (4000, 4000),
                         5: (5000, 5000), 4: (8000, 60000), 6: (60000, None)}.items():
        snapshot["steps"][index].update(startedAt=times[0], completedAt=times[1])
    assert Cook.model_validate(snapshot)
    undone_handoff = copy.deepcopy(snapshot)
    undone_handoff["steps"][4]["completedAt"] = None
    undone_handoff["steps"][6]["startedAt"] = None
    assert Cook.model_validate(undone_handoff).steps[4].startedAt == 8000
    undone_start = copy.deepcopy(undone_handoff)
    undone_start["steps"][4]["startedAt"] = None
    undone_water = copy.deepcopy(undone_start)
    undone_water["steps"][1]["completedAt"] = None
    for state in (undone_start, undone_water):
        assert Cook.model_validate(state)
    # A sequential timed Start undone through the API is saved unchanged.
    cook["steps"][1]["startedAt"] = None
    state = client.get("/api/session").json()
    state["recipes"] = {"test-pasta": {"stepIndex": 1, "completed": [0], "cook": cook}}
    saved = client.put("/api/session", json=state)
    assert saved.status_code == 200
    assert saved.json()["recipes"]["test-pasta"]["cook"] == cook


def test_recipes_version_changes_only_with_the_catalogue(client):
    """Phones re-read the recipe list only when a recipe was saved."""
    session = client.get("/api/session").json()
    assert "recipesVersion" not in session, "A kitchen whose catalogue was never edited has no version"
    recipe = client.post("/api/import-text", json={"title": "Version bowl", "text": "Ingredients:\n1 cucumber\n\nSteps:\nSlice it."}).json()
    edited = client.get("/api/session").json()
    assert edited["recipesVersion"] == str(edited["revision"])
    # A cooking save keeps the stored version, whatever the client sends.
    saved = client.put("/api/session", json=dict(edited, recipesVersion="forged")).json()
    assert saved["recipesVersion"] == edited["recipesVersion"]
    assert saved["revision"] == edited["revision"] + 1
    recipe["title"] = "Version bowl, edited"
    assert client.put("/api/recipes/" + recipe["id"], json=recipe).status_code == 200
    assert client.get("/api/session").json()["recipesVersion"] == str(saved["revision"] + 1)


def test_abandoned_cook_field_is_optional_and_validated(client):
    recipe = client.post("/api/import-text", json={"title": "Abandon bowl", "text": "Ingredients:\n1 cucumber\n\nSteps:\nSlice it.\nServe it."}).json()
    session = client.get("/api/session").json()
    cook = {"id": "cook-1", "startedAt": 1_000_000, "finishedAt": None, "flowVersion": 1,
            "steps": [{"index": i, "label": step["text"], "text": step["text"], "plannedSeconds": None,
                       "startedAt": None, "completedAt": None} for i, step in enumerate(recipe["steps"])]}
    session["recipes"][recipe["id"]] = {"stepIndex": 0, "completed": [], "checkedIngredients": [], "cook": cook}
    saved = client.put("/api/session", json=session)
    assert saved.status_code == 200, saved.text
    assert "abandonedAt" not in saved.json()["recipes"][recipe["id"]]["cook"], "Absent unless set"
    current = saved.json()
    current["recipes"][recipe["id"]]["cook"]["abandonedAt"] = 999_999
    assert client.put("/api/session", json=current).status_code == 422, "Cannot be set aside before it started"
    current["recipes"][recipe["id"]]["cook"]["abandonedAt"] = 1_000_500
    kept = client.put("/api/session", json=current)
    assert kept.status_code == 200, kept.text
    assert kept.json()["recipes"][recipe["id"]]["cook"]["abandonedAt"] == 1_000_500


def test_undone_cook_field_is_optional_and_validated(client):
    """Session timeouts: an undo's time is saved so it counts as activity."""
    recipe = client.post("/api/import-text", json={"title": "Undo bowl", "text": "Ingredients:\n1 cucumber\n\nSteps:\nSlice it.\nServe it."}).json()
    session = client.get("/api/session").json()
    cook = {"id": "cook-u", "startedAt": 1_000_000, "finishedAt": None, "flowVersion": 1,
            "steps": [{"index": i, "label": step["text"], "text": step["text"], "plannedSeconds": None,
                       "startedAt": None, "completedAt": None} for i, step in enumerate(recipe["steps"])]}
    session["recipes"][recipe["id"]] = {"stepIndex": 0, "completed": [], "checkedIngredients": [], "cook": cook}
    saved = client.put("/api/session", json=session)
    assert saved.status_code == 200, saved.text
    assert "undoneAt" not in saved.json()["recipes"][recipe["id"]]["cook"], "Absent unless set"
    current = saved.json()
    for bad in (999_999, -1, "soon", 5_000_000_000_000):
        current["recipes"][recipe["id"]]["cook"]["undoneAt"] = bad
        assert client.put("/api/session", json=current).status_code == 422, bad
    current["recipes"][recipe["id"]]["cook"]["undoneAt"] = 1_000_000
    kept = client.put("/api/session", json=current)
    assert kept.status_code == 200, kept.text
    assert kept.json()["recipes"][recipe["id"]]["cook"]["undoneAt"] == 1_000_000
