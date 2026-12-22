# Mise

Mise is a hands-free cooking companion for **Meta Ray-Ban Display** glasses. The glasses show one step at a time with a clock on whatever is cooking, while your phone or laptop is where you choose a recipe, set the servings and tick off ingredients.

![The glasses view with a pancake timer running, over an illustrative kitchen picture](docs/glasses-view.jpg)

*The browser preview of the 600 × 600 glasses view. The kitchen is a generated picture, not a photo taken through glasses.*

## What it does

- **One pinch at a time.** Focus moves to the next action, so a pinch (Enter in a browser) is enough to go on. While a timer runs, a stray pinch records nothing.
- **Timers never decide for you.** A timer that runs out turns red and keeps counting; food is done only when you confirm it.
- **Undo.** The last start or confirmation can be taken back, and the clock carries on from its original start.
- **Servings.** Ingredient amounts scale from 1 to 12 servings (a recipe written for more than 12, such as the cookies, stays as written). Cooking times stay as written.
- **Start from the phone.** Pick a recipe on the website and it opens on the glasses. With an access key set, new glasses are paired by a 4-digit code.
- **No glasses needed to try it.** The website has a practice preview and a 55-second guided demo.

![The website on a laptop, showing the bundled recipes](docs/dashboard.jpg)

## Run it

You need Python 3.14 (the version the locked packages were tested with).

```sh
python3.14 -m venv .venv
source .venv/bin/activate
pip install -r requirements.lock.txt
python server.py
```

Open <http://127.0.0.1:8765/>, choose a recipe and press **Glasses preview**. The glasses page itself is <http://127.0.0.1:8765/glasses>. Recipes and cooking progress are kept in `data/mise.sqlite3`.

No account or key is needed on your own computer. Optional settings are explained in [.env.example](.env.example).

## Tests

```sh
python -m pytest -q
npm test
```

`npm test` needs Node.js only. The browser suites (`npm run test:handoffs`, `test:pairing` and the others in `package.json`) also need `npm install`, Google Chrome, ffmpeg and the `.venv` folder above.

## How it is built

- **Server:** Python, FastAPI and SQLite. Firestore is an option for hosting (`Dockerfile`, `firebase.json`; use your own project and service name).
- **Website and glasses view:** plain JavaScript modules, HTML and CSS, with no framework and no build step.
- **Optional:** OpenAI for recipe questions, off until you add your own key. The server can also import recipes from a web page, pasted text or a Mealie library, but this version of the website has no button for it yet; the endpoints are `/api/import`, `/api/import-text` and `/api/mealie/import`.

## What the bundled recipes do not show

The ten bundled recipes are text only and run one step after another. These parts are in the code and covered by tests with synthetic data, but you will not see them until you add a recipe that uses them to `data/recipes.json` (see `tests/fixtures/recipes.json` for the format) and restart the server:

- short video clips for each step, and downloading them before you start;
- cooking two things at once, with timed handoffs between them;
- exact ingredient amounts on each step.

## Status

A working prototype. It has been tried on the glasses during development, but this version has not been checked on the device again. Judge for yourself when food is safely cooked.

## Licence

[MIT](LICENSE). The ten recipes are adapted from the L+R Cooking HUD demo, also MIT; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). This is an independent project, not affiliated with, sponsored by or endorsed by Meta or Ray-Ban. Meta and Ray-Ban are trademarks of their owners.

Found a security problem? Open an issue asking for a private contact, and leave the details out of it.
