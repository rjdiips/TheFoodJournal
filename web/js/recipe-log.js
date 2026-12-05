/* Serving math shared by the Food Journal's recipe cards. Kept as a classic
   script so the Node test can require it; recipe-log-module.js re-exports it
   for the ES-module page. */

(function (scope) {
  function clampServings(value) {
    const number = Number(value);
    if (!Number.isFinite(number)) return 1;
    return Math.min(6, Math.max(0.5, Math.round(number * 2) / 2));
  }

  function servingLabel(value) {
    const rounded = clampServings(value);
    const whole = Math.floor(rounded);
    if (rounded - whole !== 0.5) return String(whole);
    return (whole || '') + '½';
  }

  function servingPhrase(value) {
    const servings = clampServings(value);
    return servingLabel(servings) + (servings <= 1 ? ' serving' : ' servings');
  }

  function number(value) {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  }

  function entryFromRecipe(recipe, servings, meal, date) {
    const count = clampServings(servings);
    const nutrition = (recipe && recipe.nutrition) || {};
    return {
      name: String((recipe && recipe.title) || ''),
      portion: servingPhrase(count),
      calories: Math.round(number(nutrition.calories) * count),
      protein: Math.round(number(nutrition.protein) * count * 10) / 10,
      carbs: Math.round(number(nutrition.carbs) * count * 10) / 10,
      fat: Math.round(number(nutrition.fat) * count * 10) / 10,
      meal,
      date,
    };
  }

  scope.RecipeLog = { clampServings, servingLabel, servingPhrase, entryFromRecipe };
})(typeof window === 'undefined' ? globalThis : window);
