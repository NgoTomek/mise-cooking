# Third-party notices

## L+R Cooking HUD

- Project: [L+R Ray-Ban Meta Display demos / Cooking HUD](https://github.com/levin-riegner/lr-rbm-demos/tree/main/cooking-hud)
- Author/copyright: Copyright (c) 2026 Levin Riegner.
- Licence: MIT. The complete upstream licence is retained in `vendor/lr-cooking-hud/LICENSE`.
- Pinned revision: [`a3de062530734fa5038d233590f97f9aa3de9f0c`](https://github.com/levin-riegner/lr-rbm-demos/commit/a3de062530734fa5038d233590f97f9aa3de9f0c).
- Retrieved: 27 September 2026.
- Unmodified source files retained: `README.md`, `app.js`, `data.js`, `index.html`, and `styles.css` in `vendor/lr-cooking-hud/`. The repository-root `LICENSE` is copied alongside them. Upstream screenshot and icon assets are not bundled.
- The ten L+R entries in `data/recipes.json` are a structural adaptation of the recipes in upstream `cooking-hud/data.js`. It preserves recipe titles, ingredient quantities/text, preparation steps before cooking steps, explicit timer values/labels, servings, category labels and supplied total-minute estimates. Those embedded recipe data are distributed under the upstream repository's MIT licence; no separately licensed recipe catalogue was imported.
- The source supplies no descriptions or explicit step-to-ingredient quantity mappings. Descriptions are empty strings, and step ingredient arrays are empty rather than inferred. Timer values are only copied from explicit upstream `timerSec` fields; a duration mentioned solely in prose is not turned into a timer. Source duration estimates are preserved, including cases where passive waiting is described separately.
- Rebuild the normalized recipe data with `node data/normalize-lr-recipes.cjs` from this directory. `vendor/lr-cooking-hud/provenance.json` records source URLs and SHA-256 hashes.

The original repository is a prototype foundation; copying its recipes does not constitute independent culinary testing. L+R, Meta and Ray-Ban do not endorse this local adaptation. Preserve the MIT copyright and permission notice with distributed copies or substantial portions of the upstream software/data.

## Kitchen picture

`web/assets/kitchen-preview.png`, the background of the browser preview, was generated with OpenAI's image tool on 28 September 2026. It is not a photograph and shows no real place. Details are in `web/assets/kitchen-preview.provenance.md`.

## Runtime and optional service integrations

- [recipe-scrapers](https://github.com/hhursev/recipe-scrapers) is the URL-import parser installed through Python dependencies. It is MIT-licensed; its distribution includes its licence. We provide downloaded public HTML to the parser rather than letting imported URLs bypass our network checks.
- [Mealie](https://github.com/mealie-recipes/mealie) is an optional external recipe service under AGPL-3.0. No Mealie server source is bundled in this app. The adapter uses its API with a user-supplied server and token. Redistributing or modifying a Mealie server is a separate licence consideration.
- Other Python and JavaScript dependencies retain their own licences. Exact installed Python versions are recorded in `requirements.lock.txt`; the dependency distributions contain their respective notices.
