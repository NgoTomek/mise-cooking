"""Browser tests only: the normal app on a disposable database, seeded with the
bundled recipes plus the synthetic ones in tests/fixtures/recipes.json.

It reads the same variables as server.py and always binds to this computer.
"""

import json
import os
import sys
from pathlib import Path

import uvicorn

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from server import create_app  # noqa: E402  (needs the project folder on the path)

if __name__ == "__main__":
    database = Path(os.environ["MISE_DB_PATH"])  # required: never the saved kitchen
    recipes = [recipe for name in ("data/recipes.json", "tests/fixtures/recipes.json")
               for recipe in json.loads((ROOT / name).read_text(encoding="utf-8"))]
    seed = database.with_name("test-seed.json")
    seed.write_text(json.dumps(recipes), encoding="utf-8")
    uvicorn.run(create_app(db_path=database, seed_path=seed), host="127.0.0.1", port=int(os.environ["MISE_PORT"]), access_log=False)
