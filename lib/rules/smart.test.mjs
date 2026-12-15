import test from "node:test";
import assert from "node:assert/strict";
import { newGame, enter, runStep, priority, isCreature } from "./engine.mjs";
import { smartAgent } from "./smart.mjs";
import { rulesModel } from "./cards.mjs";

const LAND = { name: "Wastes", land: true, entry: "untapped", triggers: [], cost: 0 };
const C = (name, power, toughness, extra = {}) => ({ name, creature: true, power, toughness, cost: 2, value: power, triggers: [], ...extra });
const deck = () => Array.from({ length: 40 }, () => LAND);
const card = (G, m) => ({ id: G.newId(), m });
const lands = (G, S, n) => { for (let i = 0; i < n; i++) enter(G, S, card(G, LAND)); };
const passer = (over = {}) => ({ main: () => null, respond: () => null, attack: () => [], block: () => new Map(), ...over });

test("tricks: a pump spell after blocks wins the fight", () => {
  const growth = rulesModel({ name: "Giant Growth", type_line: "Instant", oracle_text: "Target creature gets +3/+3 until end of turn.", cmc: 1 });
  growth.cost = 1;
  const G = newGame(deck(), deck(), { agents: [smartAgent, passer({ block: (G, T, atk) => new Map([[atk[0], T.bf.filter(isCreature)]]) })], r: () => 0.5 });
  lands(G, G.P[0], 1);
  const a = enter(G, G.P[0], card(G, C("Bear", 2, 2))), b = enter(G, G.P[1], card(G, C("Ogre", 3, 3)));
  a.sick = b.sick = false;
  G.P[0].hand = [card(G, growth)];
  G.P[0].agent = { ...smartAgent, attack: (G, S) => S.bf.filter(isCreature) };
  G.active = 0; G.turn = 3;
  for (const st of ["beginCombat", "declareAttackers", "declareBlockers", "firstStrikeDamage", "combatDamage"]) runStep(G, st);
  assert.ok(G.P[0].bf.includes(a), "the pumped Bear survives");
  assert.ok(!G.P[1].bf.includes(b), "and kills the Ogre");
});

test("ambush: instant removal kills the best attacker after attacks are declared", () => {
  const kill = { name: "Murder", spell: true, instant: true, cost: 2, spellRemoval: [{ kind: "kill", cond: {} }], triggers: [], value: 2 };
  const G = newGame(deck(), deck(), { agents: [passer({ attack: (G, S) => S.bf.filter(isCreature) }), smartAgent], r: () => 0.5 });
  lands(G, G.P[1], 2);
  const big = enter(G, G.P[0], card(G, C("Dragon", 5, 5, { value: 5 }))), small = enter(G, G.P[0], card(G, C("Bear", 2, 2)));
  big.sick = small.sick = false;
  G.P[1].hand = [card(G, kill)];
  G.active = 0; G.turn = 3;
  runStep(G, "beginCombat"); runStep(G, "declareAttackers");
  assert.ok(!G.P[0].bf.includes(big), "the Dragon is killed");
  assert.ok(G.P[0].bf.includes(small));
});

test("lethal: burn goes to the face when it's enough", () => {
  const bolt = { name: "Bolt", spell: true, instant: true, cost: 1, spellRemoval: [{ kind: "dmg", n: 3, anyTarget: true, cond: {} }], triggers: [], value: 1 };
  const G = newGame(deck(), deck(), { agents: [smartAgent, passer()], r: () => 0.5 });
  lands(G, G.P[0], 1);
  G.P[0].hand = [card(G, bolt)];
  G.P[1].life = 3;
  G.active = 0; G.turn = 3; G.step = "main1";
  priority(G);
  assert.ok(G.ended && G.winner === 0);
});
