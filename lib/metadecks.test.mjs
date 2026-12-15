import test from "node:test";
import assert from "node:assert/strict";
import { isMetaCopy, META_DECKS } from "./metadecks.mjs";

test("meta copies: a bundled meta list, or a reference deck marked in its Notes, isn't one of your decks", () => {
  assert.equal(isMetaCopy({ name: META_DECKS[0].name, main: "" }), true);
  assert.equal(isMetaCopy({ name: "Boros Dragons", main: "4 Opt", notes: "META REFERENCE DECK (added 2026-12-15). Benchmark…" }), true);
  assert.equal(isMetaCopy({ name: "Dimir Garak Dilemmas", main: "4 Opt", notes: "v1.2 (2026-12-14)" }), false);
});
