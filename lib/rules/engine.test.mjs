import test from "node:test";
import assert from "node:assert/strict";
import { newGame, playTurn, runStep, enter, makeToken, cast, priority, flushTriggers, resolveTop, sba, power, toughness, event, isCreature } from "./engine.mjs";
import { baselineAgent } from "./agent.mjs";
import { rulesModel, buildRulesDeck } from "./cards.mjs";
import { matchupRules } from "./index.mjs";

// a scripted agent: does nothing unless told to
const passer = (over = {}) => ({ main: () => null, respond: () => null, attack: () => [], block: () => new Map(), ...over });
const LAND = { name: "Wastes", land: true, entry: "untapped", triggers: [], cost: 0 };
const C = (name, power, toughness, extra = {}) => ({ name, creature: true, power, toughness, cost: 2, value: power, triggers: [], ...extra });
const deck = (n = 40) => Array.from({ length: n }, () => LAND);
const game = (a0 = passer(), a1 = passer(), d0 = deck(), d1 = deck()) => newGame(d0, d1, { agents: [a0, a1], r: () => 0.5 });
const card = (G, m) => ({ id: G.newId(), m });
const lands = (G, S, n) => { for (let i = 0; i < n; i++) enter(G, S, card(G, LAND)); };

test("103.8a the player on the play skips their first draw; the other player draws", () => {
  const G = game();
  playTurn(G); assert.equal(G.P[0].hand.length, 7);
  G.turn++; for (const st of ["untap", "upkeep", "draw"]) runStep(G, st);
  assert.equal(G.P[1].hand.length, 8);
});

test("305.2 one land per turn", () => {
  const G = game(passer({ main: (G, S) => ({ type: "land", card: S.hand.find((c) => c.m.land) }) }));
  playTurn(G);
  assert.equal(G.P[0].landsOut, 1);
});

test("307.1 sorcery timing; 702.8 flash; 117.1a instants any time with priority", () => {
  const G = game();
  lands(G, G.P[1], 3);
  const bear = card(G, C("Bear", 2, 2)), flashy = card(G, C("Ambusher", 2, 2, { flash: true }));
  G.P[1].hand.push(bear, flashy);
  G.active = 0; G.step = "main1";
  assert.equal(cast(G, G.P[1], { card: bear }), false, "not on the opponent's turn");
  assert.equal(cast(G, G.P[1], { card: flashy }), true, "flash can");
});

test("117.7 / 701.6 a counterspell cast in response resolves first; the countered spell goes to the graveyard", () => {
  const counter = rulesModel({ name: "Cancel", cmc: 3, type_line: "Instant", oracle_text: "Counter target spell.", keywords: [] });
  counter.cost = 3;
  let done = false;
  const G = game(passer(), passer({ respond: (G, S) => { const top = G.stack.at(-1); if (!done && top?.controller !== S && top?.kind === "spell") { done = true; return { type: "cast", card: S.hand.find((c) => c.m.name === "Cancel"), target: top }; } return null; } }));
  lands(G, G.P[0], 2); lands(G, G.P[1], 3);
  const bear = card(G, C("Bear", 2, 2)); G.P[0].hand.push(bear);
  G.P[1].hand.push(card(G, counter));
  G.active = 0; G.step = "main1";
  assert.ok(cast(G, G.P[0], { card: bear }));
  priority(G);
  assert.equal(G.P[0].bf.filter(isCreature).length, 0);
  assert.ok(G.P[0].grave.includes(bear));
});

test("608.2b removal doesn't resolve if its target gained hexproof in response", () => {
  const kill = { name: "Murder", spell: true, instant: true, cost: 3, spellRemoval: [{ kind: "kill", cond: {} }], triggers: [] };
  const shield = { name: "Shield", spell: true, instant: true, cost: 1, protect: { hex: true, ind: false }, triggers: [] };
  const G = game(passer(), passer({ respond: (G, S) => { const top = G.stack.at(-1); const sh = S.hand.find((c) => c.m.name === "Shield"); return top?.kind === "spell" && top.controller !== S && sh ? { type: "cast", card: sh, target: top.target } : null; } }));
  lands(G, G.P[0], 3); lands(G, G.P[1], 1);
  const bear = enter(G, G.P[1], card(G, C("Bear", 2, 2)));
  G.P[0].hand.push(card(G, kill)); G.P[1].hand.push(card(G, shield));
  G.active = 0; G.step = "main1";
  cast(G, G.P[0], { card: G.P[0].hand.find((c) => c.m.name === "Murder"), target: bear });
  priority(G);
  assert.ok(G.P[1].bf.includes(bear));
});

/** Run one combat: P0 attacks with `atk`, P1 blocks as `blocks(atk)` says. */
function combat(atkM, blkM, blocks = (atk, bl) => new Map([[atk[0], bl]]), opts = {}) {
  const G = game(passer({ attack: (G, S) => S.bf.filter(isCreature) }), passer({ block: (G, T, atk) => blocks(atk, T.bf.filter(isCreature)), ...(opts.defender ?? {}) }));
  const A = atkM.map((m) => enter(G, G.P[0], card(G, m))); const B = blkM.map((m) => enter(G, G.P[1], card(G, m)));
  for (const o of [...A, ...B]) o.sick = false;
  if (opts.setup) opts.setup(G);
  G.active = 0; G.turn = 3;
  for (const st of ["beginCombat", "declareAttackers", "declareBlockers", "firstStrikeDamage", "combatDamage", "endCombat"]) { if (G.skipCombat && ["declareBlockers", "firstStrikeDamage", "combatDamage"].includes(st)) continue; runStep(G, st); }
  sba(G);
  return { G, A, B };
}

test("302.6 summoning sickness; 702.10 haste", () => {
  const G = game(passer({ attack: (G, S) => S.bf.filter(isCreature) }));
  const sick = enter(G, G.P[0], card(G, C("Bear", 2, 2))), fast = enter(G, G.P[0], card(G, C("Raider", 2, 2, { haste: true })));
  G.active = 0; G.turn = 3; runStep(G, "beginCombat"); runStep(G, "declareAttackers");
  assert.deepEqual(G.attackers, [fast]);
  assert.ok(!sick.tapped && fast.tapped, "508.1f attackers tap");
});

test("509.1 / 702.9b fliers can only be blocked by flying or reach", () => {
  let r = combat([C("Bird", 2, 2, { flying: true })], [C("Bear", 2, 2)]);
  assert.equal(r.G.P[1].life, 18);
  r = combat([C("Bird", 2, 2, { flying: true })], [C("Spider", 1, 4, { reach: true })]);
  assert.equal(r.G.P[1].life, 20);
});

test("702.111b menace can't be blocked by one creature", () => {
  const r = combat([C("Rogue", 3, 3, { menace: true })], [C("Bear", 2, 2)]);
  assert.equal(r.G.P[1].life, 17);
});

test("510.4 / 702.7 first strike kills the blocker before it strikes back", () => {
  const r = combat([C("Knight", 2, 2, { firstStrike: true })], [C("Bear", 2, 2)]);
  assert.ok(r.G.P[0].bf.includes(r.A[0]) && !r.G.P[1].bf.includes(r.B[0]));
});

test("702.19b trample spills over; 702.2c deathtouch needs only 1 lethal", () => {
  let r = combat([C("Rhino", 5, 5, { trample: true })], [C("Bear", 2, 2)]);
  assert.equal(r.G.P[1].life, 17);
  r = combat([C("Snake", 4, 4, { trample: true, deathtouch: true })], [C("Wall", 0, 6)]);
  assert.equal(r.G.P[1].life, 17);
  assert.equal(r.G.P[1].bf.filter(isCreature).length, 0);
});

test("702.15b lifelink", () => {
  const r = combat([C("Cleric", 3, 3, { lifelink: true })], [], () => new Map());
  assert.deepEqual([r.G.P[0].life, r.G.P[1].life], [23, 17]);
});

test("615 a fog prevents all combat damage this turn", () => {
  const r = combat([C("Rhino", 5, 5)], [], () => new Map(), { setup: (G) => { G.prevent.all = true; } });
  assert.equal(r.G.P[1].life, 20);
});

test("704.5b drawing from an empty library loses; 704.5j legend rule keeps one", () => {
  let G = game(passer(), passer(), deck(7), deck(40));
  playTurn(G); playTurn(G); playTurn(G); sba(G);
  assert.equal(G.winner, 1); assert.equal(G.reason, "decked");
  G = game();
  const leg = C("Garak", 3, 3, { legend: true });
  enter(G, G.P[0], card(G, leg)); enter(G, G.P[0], card(G, leg)); sba(G);
  assert.equal(G.P[0].bf.filter(isCreature).length, 1);
});

test("514.1 discard to seven in cleanup; 514.2 damage wears off", () => {
  const G = game(passer(), passer(), deck(), deck());
  G.P[0].hand.push(card(G, LAND), card(G, LAND));
  const bear = enter(G, G.P[0], card(G, C("Bear", 2, 3))); bear.damage = 2;
  G.active = 0; runStep(G, "cleanup");
  assert.equal(G.P[0].hand.length, 7); assert.equal(bear.damage, 0);
});

test("603.3b active player's triggers go on the stack first, so the other player's resolve first", () => {
  const G = game();
  const up = { ev: "upkeep", eff: { gain: 1, any: 1 } };
  enter(G, G.P[0], card(G, C("A", 1, 1, { triggers: [{ ...up }] })));
  G.active = 0;
  event(G, "upkeep", { S: G.P[0] });
  G.pending.push({ kind: "trigger", controller: G.P[1], src: null, eff: { gain: 1, any: 1 }, ctx: {}, id: 999 });
  flushTriggers(G);
  assert.equal(G.stack.at(-1).controller, G.P[1]);
});

test("adapter: counterspells, fogs, flash, Settle and Aetherize are read from text", () => {
  const m = (oracle_text, type_line = "Instant", keywords = []) => rulesModel({ name: "X", cmc: 2, type_line, oracle_text, keywords });
  assert.deepEqual(m("Counter target spell unless its controller pays {3}.").counter, { only: "any", mv: null, mvDir: null, unless: 3 });
  assert.equal(m("Counter target noncreature spell.").counter.only, "noncreature");
  assert.equal(m("Counter target spell with mana value 2.").counter.mv, 2);
  assert.ok(m("Prevent all combat damage that would be dealt this turn.").fog.all);
  assert.ok(m("Exile all attacking creatures target player controls.").exileAttackers);
  assert.ok(m("Return all attacking creatures to their owner's hand.").bounceAttackers);
  assert.ok(m("Flash\nWhen this creature enters, draw a card.", "Creature — Elf", ["Flash"]).flash);
});

test("whole games: a creature deck beats a do-nothing deck; games end", () => {
  const D = buildRulesDeck("24 Forest\n36 Bear", [{ name: "Forest", type_line: "Basic Land — Forest", oracle_text: "({T}: Add {G}.)", cmc: 0 }, { name: "Bear", type_line: "Creature — Bear", oracle_text: "", power: "2", toughness: "2", cmc: 2, mana_cost: "{1}{G}" }]);
  const W = buildRulesDeck("60 Wastes", [{ name: "Wastes", type_line: "Land", oracle_text: "{T}: Add {C}.", cmc: 0 }]);
  const r = matchupRules(D, W, { games: 20 });
  assert.equal(r.win, 1);
  assert.ok(r.avgTurns < 12);
});

test("106 / 202 colored mana: pips need matching sources; hybrid, Verges, Hidden Lair, Treasures", async () => {
  const { rulesModel } = await import("./cards.mjs");
  const { canPay, parseCost } = await import("./mana.mjs");
  const land = (name, type_line, oracle_text, produced_mana) => rulesModel({ name, type_line, oracle_text, produced_mana, cmc: 0 });
  const swamp = land("Swamp", "Basic Land — Swamp", "({T}: Add {B}.)", ["B"]);
  const island = land("Island", "Basic Land — Island", "({T}: Add {U}.)", ["U"]);
  const grave = land("Watery Grave", "Land — Island Swamp", "({T}: Add {U} or {B}.)\nAs this land enters, you may pay 2 life. If you don't, it enters tapped.", ["B", "U"]);
  const verge = land("Gloomlake Verge", "Land", "{T}: Add {U}.\n{T}: Add {B}. Activate only if you control an Island or a Swamp.", ["B", "U"]);
  const lair = land("Hidden Lair", "Land", "{T}: Add {C}.\n{T}: Add {U} or {B}. Activate only if this land entered this turn or if you control a basic land.", ["B", "C", "U"]);
  assert.deepEqual(parseCost("{2}{U}{B}"), { generic: 2, pips: ["U", "B"] });
  assert.deepEqual(parseCost("{1}{U/B}{U/B}"), { generic: 1, pips: ["UB", "UB"] });
  assert.deepEqual(parseCost("{1}{G} // {G}"), { generic: 1, pips: ["G"] }, "two-faced cards cost their front face");
  const board = (...ms) => { const G = game(); for (const m of ms) enter(G, G.P[0], card(G, m)); G.turn = 5; for (const o of G.P[0].bf) o.enteredTurn = 1; return G; };
  let G = board(swamp, swamp);
  assert.equal(canPay(G.P[0], G, parseCost("{U}{U}")), false, "two Swamps can't make UU");
  assert.equal(canPay(G.P[0], G, parseCost("{U/B}{U/B}")), true, "hybrid");
  G = board(grave, island);
  assert.equal(canPay(G.P[0], G, parseCost("{U}{B}")), true, "Watery Grave makes B while Island makes U");
  G = board(verge);
  assert.equal(canPay(G.P[0], G, parseCost("{B}")), false, "Verge's B needs an Island or Swamp");
  G = board(verge, swamp);
  assert.equal(canPay(G.P[0], G, parseCost("{U}{B}")), true);
  G = board(lair, grave);
  assert.equal(canPay(G.P[0], G, parseCost("{U}{U}")), false, "Hidden Lair is colorless without a basic");
  G = board(lair, swamp);
  assert.equal(canPay(G.P[0], G, parseCost("{U}{B}")), true);
  G = board(swamp); G.P[0].treasures = 1;
  assert.equal(canPay(G.P[0], G, parseCost("{G}{B}")), true, "a Treasure makes any color");
});

test("Peace in Our Time (104.2b alternate win), The Needs of the Many (601.2h sacrifice cost), Morningtide's Light, Split Up", async () => {
  const { rulesModel } = await import("./cards.mjs");
  const peaceM = rulesModel({ name: "Peace in Our Time", type_line: "Enchantment", mana_cost: "{3}{W}", cmc: 4, oracle_text: "At the beginning of combat on each player's turn, that player may draw a card. If they do, they can't attack this turn and you put a peace counter on this enchantment.\nAt the beginning of your upkeep, if this enchantment has twelve or more peace counters on it, you win the game." });
  assert.deepEqual(peaceM.peace, { win: 12 });
  // the active player takes the draw: draws, can't attack, counter goes up; at 12 the controller wins in upkeep
  const G = game(passer({ acceptPeace: () => true, attack: (G, S) => S.bf.filter(isCreature) }), passer());
  const p = enter(G, G.P[1], card(G, peaceM));
  const bear = enter(G, G.P[0], card(G, C("Bear", 2, 2))); bear.sick = false;
  G.active = 0; G.turn = 3;
  const hand = G.P[0].hand.length;
  runStep(G, "beginCombat"); runStep(G, "declareAttackers");
  assert.equal(G.P[0].hand.length, hand + 1);
  assert.equal(G.attackers.length, 0, "can't attack after taking the draw");
  assert.equal(p.peace, 1);
  p.peace = 12; G.active = 1; runStep(G, "upkeep");
  assert.ok(G.ended && G.winner === 1 && G.reason === "peace");

  const needs = rulesModel({ name: "The Needs of the Many", type_line: "Instant", mana_cost: "{1}{W}", cmc: 2, oracle_text: "As an additional cost to cast this spell, sacrifice a creature.\nCreatures you control gain hexproof and indestructible until end of turn. You gain hexproof until end of turn. Prevent all damage that would be dealt to you this turn. Exile The Needs of the Many." });
  assert.ok(needs.sacCost && needs.teamShield && needs.fog.player);
  const morning = rulesModel({ name: "Morningtide's Light", type_line: "Sorcery", mana_cost: "{3}{W}", cmc: 4, oracle_text: "Exile any number of target creatures. At the beginning of the next end step, return those cards to the battlefield tapped under their owners' control.\nUntil your next turn, prevent all damage that would be dealt to you.\nExile Morningtide's Light." });
  assert.ok(morning.fog.untilNext);
  const split = rulesModel({ name: "Split Up", type_line: "Sorcery", mana_cost: "{1}{W}{W}", cmc: 3, oracle_text: "Choose one —\n• Destroy all tapped creatures.\n• Destroy all untapped creatures." });
  assert.ok(split.splitUp);

  // Needs can't be cast without a creature to sacrifice; with one, it's sacrificed
  const H = game();
  lands(H, H.P[0], 2); H.active = 1; H.step = "declareBlockers";
  const nc = card(H, { ...needs, cost: 2, manaCost: { generic: 2, pips: [] } }); H.P[0].hand.push(nc);
  assert.equal(cast(H, H.P[0], { card: nc }), false);
  const tok = enter(H, H.P[0], card(H, C("Thopter", 1, 1)));
  assert.equal(cast(H, H.P[0], { card: nc }), true);
  assert.ok(!H.P[0].bf.includes(tok));
});

test("removal that pays the opponent: Erode's basic land, Get Lost's Maps, Settle's lands", async () => {
  const { rulesModel } = await import("./cards.mjs");
  const erode = rulesModel({ name: "Erode", type_line: "Instant", mana_cost: "{W}", cmc: 1, oracle_text: "Destroy target creature or planeswalker. Its controller may search their library for a basic land card, put it onto the battlefield tapped, then shuffle." });
  const lost = rulesModel({ name: "Get Lost", type_line: "Instant", mana_cost: "{1}{W}", cmc: 2, oracle_text: "Destroy target creature, enchantment, or planeswalker. Its controller creates two Map tokens." });
  assert.equal(erode.giftLand, 1); assert.equal(lost.giftMaps, 2);
  const BASIC = { name: "Forest", land: true, entry: "untapped", triggers: [], cost: 0, mana: { base: "G", cond: [], types: ["Forest"], basic: true } };
  const G = newGame(deck(), Array.from({ length: 40 }, () => BASIC), { agents: [passer(), passer()], r: () => 0.5 });
  lands(G, G.P[0], 3);
  const bear = enter(G, G.P[1], card(G, C("Bear", 2, 2)));
  G.active = 0; G.step = "main1";
  const e = card(G, { ...erode, manaCost: { generic: 1, pips: [] } }); G.P[0].hand.push(e);
  cast(G, G.P[0], { card: e, target: bear }); priority(G);
  assert.equal(G.P[1].landsOut, 1, "the opponent got a basic land");
  const bear2 = enter(G, G.P[1], card(G, C("Bear", 2, 2)));
  const l = card(G, { ...lost, manaCost: { generic: 2, pips: [] } }); G.P[0].hand.push(l);
  cast(G, G.P[0], { card: l, target: bear2 }); priority(G);
  assert.equal(G.P[1].junk, 2, "and two Maps");
});

test("riders: a counterspell that exiles (614.1a) and a pump that untaps", async () => {
  const { rulesModel } = await import("./cards.mjs");
  const nml = rulesModel({ name: "No More Lies", type_line: "Instant", mana_cost: "{W}{U}", cmc: 2, oracle_text: "Counter target spell unless its controller pays {3}. If that spell is countered this way, exile it instead of putting it into its owner's graveyard." });
  const leap = rulesModel({ name: "Acrobatic Leap", type_line: "Instant", mana_cost: "{W}", cmc: 1, oracle_text: "Target creature gets +1/+3 and gains flying until end of turn. Untap it." });
  assert.equal(nml.counter.exile, true); assert.equal(nml.counter.unless, 3);
  assert.equal(leap.trick.untap, true); assert.equal(leap.trick.t, 3);
});

test("306/606 planeswalkers: loyalty, one ability a turn, combat damage removes loyalty (120.3c), 704.5i", () => {
  const theorist = rulesModel({ name: "The Theorist, Jace Beleren", type_line: "Legendary Planeswalker — Jace", mana_cost: "{2}{U}{U}", cmc: 4, loyalty: "3",
    oracle_text: "At the beginning of each opponent's draw step, you draw a card.\n+1: Create a 1/1 blue Illusion creature token.\n−2: For each opponent, return up to one target artifact or creature that player controls to its owner's hand.\n−6: Draw three cards." });
  assert.equal(theorist.pw.loyalty, 3); assert.deepEqual(theorist.pw.abil.map((a) => a.cost), [1, -2, -6]);
  assert.equal(theorist.etb, undefined, "abilities aren't an enters effect");
  const G = game();
  const w = enter(G, G.P[0], card(G, theorist));
  G.active = 0; G.step = "main1";
  const act = (i) => { G.P[0].agent = passer({ main: (g, S) => (S === G.P[0] && w.pwTurn !== G.turn ? { type: "loyalty", o: w, i } : null) }); priority(G); };
  act(0);
  assert.equal(w.loyalty, 4); assert.equal(G.P[0].bf.filter(isCreature).length, 1, "+1 made a token");
  act(0); assert.equal(w.loyalty, 4, "once per turn");
  // an unblocked 4-power attacker sent at it kills it
  const ogre = enter(G, G.P[1], card(G, C("Ogre", 4, 4))); ogre.sick = false;
  G.active = 1; G.P[1].agent = passer({ attack: () => [ogre], attackTargets: () => new Map([[ogre, w]]) });
  G.P[0].agent = passer();
  for (const st of ["beginCombat", "declareAttackers", "declareBlockers", "combatDamage"]) runStep(G, st);
  assert.equal(G.P[0].life, 20, "the player took nothing");
  assert.ok(!G.P[0].bf.includes(w), "0 loyalty: it dies");
});

test("creature lands: animate with other mana, attack, revert at cleanup", async () => {
  const { canAnimate } = await import("./engine.mjs");
  const anch = rulesModel({ name: "Restless Anchorage", type_line: "Land", oracle_text: "This land enters tapped.\n{T}: Add {W} or {U}.\n{1}{W}{U}: Until end of turn, this land becomes a 2/3 white and blue Bird creature with flying. It's still a land.\nWhenever this land attacks, create a Map token." });
  assert.deepEqual([anch.manland.p, anch.manland.t, anch.manland.grant.flying], [2, 3, true]);
  const PL = { name: "Plains", land: true, entry: "untapped", triggers: [], cost: 0, mana: { base: "W", cond: [], types: ["Plains"], basic: true } };
  const IS = { name: "Island", land: true, entry: "untapped", triggers: [], cost: 0, mana: { base: "U", cond: [], types: ["Island"], basic: true } };
  const G = game();
  const S = G.P[0];
  const l = enter(G, S, card(G, anch)); l.sick = false;
  assert.equal(canAnimate(G, S, l), false, "it can't pay for itself");
  enter(G, S, card(G, PL)); enter(G, S, card(G, IS)); enter(G, S, card(G, PL));
  assert.equal(canAnimate(G, S, l), true);
  G.active = 0; S.agent = passer({ respond: (g, P) => (P === S && !l.animated && g.step === "beginCombat" ? { type: "animate", o: l } : null), attack: () => [l] });
  for (const st of ["beginCombat", "declareAttackers", "declareBlockers", "combatDamage"]) runStep(G, st);
  assert.equal(G.P[1].life, 18, "a 2/3 flier connected");
  runStep(G, "cleanup");
  assert.equal(isCreature(l), false, "a land again");
});

test("Empower Jace makes a Jace token, then adds loyalty; Pinnacle Starcage exiles small things", () => {
  const mach = rulesModel({ name: "Jace's Machinations", type_line: "Instant", mana_cost: "{2}{U}", cmc: 3, oracle_text: "Until end of turn, you may activate loyalty abilities of Jace planeswalkers you control on any player's turn any time you could cast an instant. Empower Jace 8." });
  const cage = rulesModel({ name: "Pinnacle Starcage", type_line: "Artifact", mana_cost: "{1}{W}{W}", cmc: 3, oracle_text: "When this artifact enters, exile all artifacts and creatures with mana value 2 or less until this artifact leaves the battlefield." });
  assert.equal(mach.empower, 8); assert.equal(cage.sweep.mvMax, 2); assert.equal(cage.artifact, true);
  const G = game();
  lands(G, G.P[0], 5);
  G.active = 0; G.step = "main1";
  const c = card(G, { ...mach, manaCost: { generic: 3, pips: [] } }); G.P[0].hand.push(c);
  cast(G, G.P[0], { card: c }); priority(G);
  const j = G.P[0].bf.find((o) => o.m.jaceToken);
  assert.ok(j); assert.equal(j.loyalty, 8);
  const bear = enter(G, G.P[1], card(G, C("Bear", 2, 2))); const big = enter(G, G.P[1], card(G, { ...C("Big", 5, 5), cost: 5 }));
  G.P[1].junk = 2;
  const k = card(G, { ...cage, manaCost: { generic: 2, pips: [] } }); G.P[0].hand.push(k);
  cast(G, G.P[0], { card: k }); priority(G);
  assert.ok(!G.P[1].bf.includes(bear) && G.P[1].bf.includes(big)); assert.equal(G.P[1].junk, 0);
});

test("The Vision: each noncreature spell picks an unused mode and is a dilemma (Garak drains)", () => {
  const vision = rulesModel({ name: "The Vision", type_line: "Legendary Artifact Creature — Robot Hero", mana_cost: "{4}", cmc: 4, power: "2", toughness: "5", keywords: ["Flying", "Vigilance"],
    oracle_text: "Flying, vigilance\nWhenever you cast a noncreature spell, choose one that hasn't been chosen this turn —\n• Solar Beam — The Vision gains double strike until end of turn.\n• Density Control — The Vision gains indestructible until end of turn.\n• Technopathy — Draw a card." });
  assert.deepEqual(vision.castModes, ["doubleStrike", "indestructible", "draw"]);
  const G = game();
  lands(G, G.P[0], 4);
  const v = enter(G, G.P[0], card(G, vision)); v.sick = true; // can't attack: it draws first
  enter(G, G.P[0], card(G, { ...C("Tailor", 1, 1), dilemmaDrain: 2 }));
  G.active = 0; G.step = "main1";
  const opt = () => card(G, { name: "Opt", spell: true, instant: true, cost: 1, manaCost: { generic: 1, pips: [] }, etb: { any: 0 }, triggers: [] });
  const hand0 = G.P[0].hand.length;
  for (let i = 0; i < 4; i++) { const c = opt(); G.P[0].hand.push(c); cast(G, G.P[0], { card: c }); priority(G); }
  assert.equal(G.P[0].hand.length, hand0 + 1, "drew once (Technopathy), the other modes don't draw");
  assert.equal(G.P[1].life, 14, "three dilemmas, then no mode left: drained 2 × 3");
});
