import test from "node:test";
import assert from "node:assert/strict";
import { functionsOf, clauses, groupCards, groupKey, familyKey, primaryOf, curriculum, lessons, jaccard, neighbours } from "./functions.mjs";
import { simReads } from "./clauseread.mjs";

const C = (name, type_line, oracle_text, extra = {}) => ({ name, cmc: 2, type_line, oracle_text, keywords: [], ...extra });
const wrath = C("Day of Judgment", "Sorcery", "Destroy all creatures.");
const cancel = C("Cancel", "Instant", "Counter target spell.");
const elf = C("Llanowar Elves", "Creature — Elf Druid", "{T}: Add {G}.", { power: "1", toughness: "1" });
const act = C("Heartless Act", "Instant", "Choose one —\n• Destroy target creature with no counters on it.\n• Remove up to three counters from target creature.");
const garak = C("Elim Garak, Simple Tailor", "Legendary Creature — Cardassian", "Menace\nWhenever you face a dilemma, each opponent loses 2 life and you gain 2 life. (You face a dilemma as you choose one or more modes for a spell or ability.)", { power: "3", toughness: "3", keywords: ["Menace"] });
const bolt = C("Bolt", "Instant", "Bolt deals 3 damage to any target.");
const shock = C("Shock", "Instant", "Shock deals 2 damage to any target.");

test("functions: the job each card does", () => {
  assert.deepEqual(functionsOf(wrath), ["wipe"]);
  assert.deepEqual(functionsOf(cancel), ["counter"]);
  assert.ok(functionsOf(elf).includes("ramp"));
  assert.deepEqual(functionsOf(act), ["kill", "modal"]);
  const g = functionsOf(garak);
  for (const f of ["drain", "lifegain", "evasion", "modal"]) assert.ok(g.includes(f), f);
  assert.equal(primaryOf(functionsOf(act)), "kill");
  assert.equal(primaryOf([]), "vanilla");
});

test("clauses: card name becomes 'this', numbers become N, so the same clause matches across cards", () => {
  assert.deepEqual(clauses(bolt), ["this deals N damage to any target."]);
  assert.deepEqual(clauses(bolt), clauses(shock));
  assert.deepEqual(clauses(act), ["Choose one —", "Destroy target creature with no counters on it.", "Remove up to three counters from target creature."]);
  assert.ok(!clauses(garak).some((c) => /\(/.test(c)), "reminder text dropped");
});

test("groups and families partition the cards; Jaccard neighbours are only for lookup", () => {
  const cards = [wrath, cancel, elf, act, garak, bolt, shock];
  const groups = groupCards(cards);
  const names = groups.flatMap((g) => g.cards).sort();
  assert.deepEqual(names, cards.map((c) => c.name).sort(), "every card in exactly one group");
  assert.equal(groupKey(bolt), groupKey(shock));
  assert.equal(familyKey(bolt), "spell|damage");
  assert.equal(jaccard(["a", "b"], ["b", "c"]), 1 / 3);
  assert.equal(neighbours(cards, bolt, 1)[0].name, "Shock");
});

test("curriculum: simplest card first, frontier is the first not understood; lessons rank by cards unlocked", () => {
  const cards = [bolt, shock, C("Big Bolt", "Instant", "Big Bolt deals 5 damage to any target. Scry 1."), C("Odd Bolt", "Instant", "Odd Bolt deals 3 damage to any target. Its controller loses their next turn.")];
  const knows = new Set(["this deals N damage to any target.", "Scry N."]);
  const { info, byFunction } = curriculum(cards, (cl) => knows.has(cl));
  assert.equal(byFunction.damage.order[0].name, "Bolt");
  assert.equal(byFunction.damage.frontier.name, "Odd Bolt");
  const L = lessons(info);
  assert.equal(L[0].clause, "Its controller loses their next turn.");
  assert.equal(L[0].unlocks, 1);
});

test("the sim's clause reader: reads what duelModel reads, not what it doesn't", () => {
  assert.ok(simReads("this deals N damage to any target.", bolt));
  assert.ok(simReads("{T}: Add {G}.", elf));
  assert.ok(simReads("Choose one —", act));
  assert.ok(simReads("Counter target spell.", cancel), "counterspells are read by the rules engine");
  assert.ok(simReads("Landfall — Whenever a land you control enters, put a +N/+N counter on this creature.", elf), "+N/+N counters probe as +1/+1");
  assert.ok(!simReads("Enchant creature", cancel), "Auras aren't modelled yet");
});
