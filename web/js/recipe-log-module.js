/* ES-module interface to the shared serving math. */

import './recipe-log.js';

/**
 * @typedef {{calories: number, protein: number, carbs: number, fat: number}} RecipeNutrition
 * @typedef {{title: string, nutrition: RecipeNutrition}} RecipeCard
 * @typedef {{name: string, portion: string, calories: number, protein: number,
 *   carbs: number, fat: number, meal: string, date: string}} RecipeEntry
 * @typedef {{clampServings: (value: number) => number,
 *   servingLabel: (value: number) => string,
 *   servingPhrase: (value: number) => string,
 *   entryFromRecipe: (recipe: RecipeCard, servings: number, meal: string, date: string) => RecipeEntry}} RecipeLogApi
 */

/** @type {Window & {RecipeLog?: RecipeLogApi}} */
const scope = window;
if (!scope.RecipeLog) throw new Error('recipe-log.js did not register RecipeLog');

/** @type {RecipeLogApi} */
export const RecipeLog = scope.RecipeLog;
