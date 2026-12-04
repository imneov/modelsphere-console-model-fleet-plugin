import assert from "node:assert/strict";
import test from "node:test";
import { recipeVersions } from "../src/recipeVersions.ts";

test("selecting historical versions keeps every option at the same index", () => {
  const history = ["1.3.0", "1.2.0", "1.1.0"];
  for (const latest of ["1.3.0", undefined]) {
    const initial = recipeVersions(history, latest, "1.3.0");
    for (const selected of ["1.2.0", "1.1.0", "1.3.0"]) {
      assert.deepEqual(recipeVersions(history, latest, selected), initial);
    }
  }
  assert.deepEqual(history, ["1.3.0", "1.2.0", "1.1.0"]);
});

test("latest and selected versions remain available when absent from history", () => {
  assert.deepEqual(recipeVersions(["1.1.0", "1.1.0"], "1.2.0", "1.0.0"), ["1.2.0", "1.1.0", "1.0.0"]);
  assert.deepEqual(recipeVersions([], "1.2.0", "1.2.0"), ["1.2.0"]);
  assert.deepEqual(recipeVersions([], undefined, "1.0.0"), ["1.0.0"]);
  assert.deepEqual(recipeVersions([]), []);
});
