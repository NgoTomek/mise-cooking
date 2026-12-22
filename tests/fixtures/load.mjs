// bundled: the recipes the app ships. fixtures: synthetic recipes written for
// these tests only (step clips, parallel cooking, timed handoffs, labels),
// because no bundled recipe uses those features. They are not recipes to cook.
import {readFileSync} from 'node:fs';
const read = path => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
export const bundled = read('../../data/recipes.json');
export const fixtures = read('./recipes.json');
export const byId = Object.fromEntries([...bundled, ...fixtures].map(recipe => [recipe.id, recipe]));
export const noodleBowl = byId['fixture-noodle-bowl'];
export const overnightBuns = byId['fixture-overnight-buns'];
export const ricePot = byId['fixture-rice-pot'];
