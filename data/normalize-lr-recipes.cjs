// Converts the vendored, inspected upstream recipe data without changing its content.
// Run from any directory with: node path/to/normalize-lr-recipes.cjs
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const vendor = path.resolve(__dirname, '../vendor/lr-cooking-hud');
const commit = 'a3de062530734fa5038d233590f97f9aa3de9f0c';
const sourceUrl = `https://github.com/levin-riegner/lr-rbm-demos/tree/${commit}/cooking-hud`;
const upstream = vm.runInNewContext(
  fs.readFileSync(path.join(vendor, 'data.js'), 'utf8') + '\nRECIPES;',
  Object.create(null),
  { timeout: 1000 }
);
if (!Array.isArray(upstream) || upstream.length > 10) throw new Error('Unexpected recipe count');
const recipes = upstream.map(recipe => ({
  id: recipe.id,
  title: recipe.name,
  description: '',
  servings: recipe.servings ?? null,
  sourceUrl,
  ingredients: recipe.shop.map(({ qty, item }) => `${qty} ${item}`.trim()),
  steps: ['prep', 'cook'].flatMap(phase => recipe[phase].map(step => ({
    text: step.text,
    // Upstream does not map ingredient amounts to steps; do not infer allocations.
    ingredients: [],
    timerSeconds: step.timerSec ?? null,
    timerLabel: step.tag ?? '',
    phase,
    sourceStepId: step.id
  }))),
  tags: recipe.eyebrow ? [recipe.eyebrow] : [],
  totalMinutes: recipe.totalMin ?? null
}));
if (new Set(recipes.map(recipe => recipe.id)).size !== recipes.length) throw new Error('Duplicate recipe ID');
fs.writeFileSync(path.join(__dirname, 'recipes.json'), JSON.stringify(recipes, null, 2) + '\n');
console.log(`Normalized ${recipes.length} recipes and ${recipes.reduce((sum, recipe) => sum + recipe.steps.length, 0)} steps.`);
