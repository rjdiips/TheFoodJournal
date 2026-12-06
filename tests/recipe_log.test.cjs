/* Serving math and journal rows, run by tests/test_recipe_log.py with Node. */

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

require(path.join(__dirname, '..', 'web', 'js', 'recipe-log.js'));
const Log = globalThis.RecipeLog;

test('every half serving uses a fraction', () => {
  assert.equal(Log.servingLabel(0.5), '½');
  assert.equal(Log.servingLabel(1), '1');
  assert.equal(Log.servingLabel(1.5), '1½');
  assert.equal(Log.servingLabel(2.5), '2½');
  assert.equal(Log.servingLabel(6), '6');
});

test('the portion phrase is singular at half a serving', () => {
  assert.equal(Log.servingPhrase(0.5), '½ serving');
  assert.equal(Log.servingPhrase(1), '1 serving');
  assert.equal(Log.servingPhrase(2.5), '2½ servings');
});

test('servings snap to half steps and clamp between 0.5 and 6', () => {
  assert.equal(Log.clampServings(0), 0.5);
  assert.equal(Log.clampServings(-3), 0.5);
  assert.equal(Log.clampServings(0.74), 0.5);
  assert.equal(Log.clampServings(1.24), 1);
  assert.equal(Log.clampServings(9), 6);
  assert.equal(Log.clampServings(Number.NaN), 1);
});

test('repeated half steps cannot pass the floor or ceiling', () => {
  let up = 1;
  for (let i = 0; i < 20; i += 1) up = Log.clampServings(up + 0.5);
  assert.equal(up, 6);

  let down = 1;
  for (let i = 0; i < 20; i += 1) down = Log.clampServings(down - 0.5);
  assert.equal(down, 0.5);
});

test('an entry scales calories and macros from per-serving values', () => {
  const recipe = {
    title: 'Dal',
    nutrition: { calories: 380, protein: 16, carbs: 42, fat: 17 },
  };
  assert.deepEqual(Log.entryFromRecipe(recipe, 1.5, 'lunch', '2026-12-05'), {
    name: 'Dal',
    portion: '1½ servings',
    calories: 570,
    protein: 24,
    carbs: 63,
    fat: 25.5,
    meal: 'lunch',
    date: '2026-12-05',
  });
});

test('missing or negative nutrition logs zeros, never NaN', () => {
  const entry = Log.entryFromRecipe(
    { title: 'Mystery', nutrition: { calories: -5, protein: null, carbs: undefined, fat: 'x' } },
    1,
    'snack',
    '2026-12-05',
  );
  assert.deepEqual(
    [entry.calories, entry.protein, entry.carbs, entry.fat],
    [0, 0, 0, 0],
  );
});
