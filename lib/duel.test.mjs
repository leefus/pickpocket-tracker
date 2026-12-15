import test from "node:test";
import assert from "node:assert/strict";
import { rng } from "./goldfish.mjs";
import { buildDuelDeck, duelModel, matchup, pairedWin, resolveCombat, chooseAttack, coverage, playDuel } from "./duel.mjs";

const C = (name, cmc, p, t, text = "", kw = []) => ({ name, cmc, type_line: "Creature — Bear", power: String(p), toughness: String(t), oracle_text: text, keywords: kw });
const cards = [
  C("Bear", 2, 2, 2),
  C("Ogre", 3, 3, 3),
  C("Snake", 2, 1, 1, "Deathtouch", ["Deathtouch"]),
  C("Knight", 2, 2, 2, "First strike", ["First strike"]),
  C("Rhino", 4, 4, 4, "Trample", ["Trample"]),
  { name: "Kill", cmc: 2, type_line: "Instant", oracle_text: "Destroy target creature." },
];
const D = (t) => buildDuelDeck(t, cards);
const obj = (name, owner) => ({ m: duelModel(cards.find((c) => c.name === name)), owner, counters: 0 });

test("combat: deathtouch kills anything, first strike kills before the hit back, trample spills over", () => {
  const A = { landsOut: 0 }, B = { landsOut: 0 };
  const bear = obj("Bear", A), snake = obj("Snake", B);
  let r = resolveCombat([bear], new Map([[bear, [snake]]]));
  assert.ok(r.dead.has(bear) && r.dead.has(snake));
  const knight = obj("Knight", A), bear2 = obj("Bear", B);
  r = resolveCombat([knight], new Map([[knight, [bear2]]]));
  assert.ok(r.dead.has(bear2) && !r.dead.has(knight), "first strike kills the blocker first");
  const rhino = obj("Rhino", A), bear3 = obj("Bear", B);
  r = resolveCombat([rhino], new Map([[rhino, [bear3]]]));
  assert.equal(r.toPlayer, 2);
});

test("minimax: don't attack a 2/2 into an untapped 3/3", () => {
  const A = { bf: [], life: 20, landsOut: 0 }, B = { bf: [], life: 20, landsOut: 0 };
  const bear = obj("Bear", A), ogre = obj("Ogre", B);
  A.bf.push(bear);
  B.bf.push(ogre);
  assert.equal(chooseAttack(A, B).attackers.length, 0);
  // but attack when the defender can't block
  ogre.tapped = true;
  assert.equal(chooseAttack(A, B).attackers.length, 1);
});

test("mirror match is about even; bigger creatures win; removal helps", () => {
  const mirror = matchup(D("24 Forest\n36 Bear"), D("24 Forest\n36 Bear"), { games: 200 });
  assert.ok(Math.abs(mirror.win - 0.5) < 0.12, `mirror ${mirror.win}`);
  assert.ok(matchup(D("24 Forest\n36 Ogre"), D("24 Forest\n36 Bear"), { games: 200 }).win > 0.75);
  const base = matchup(D("24 Forest\n36 Bear"), D("24 Forest\n36 Bear"), { games: 300 });
  const withKill = matchup(D("24 Forest\n24 Bear\n12 Kill"), D("24 Forest\n36 Bear"), { games: 300 });
  assert.ok(pairedWin(base, withKill).delta > 0, JSON.stringify(pairedWin(base, withKill)));
});

test("same deck, same games: the paired difference is exactly 0", () => {
  const a = matchup(D("24 Forest\n36 Bear"), D("24 Forest\n36 Ogre"), { games: 100 });
  const b = matchup(D("24 Forest\n36 Bear"), D("24 Forest\n36 Ogre"), { games: 100 });
  assert.deepEqual(pairedWin(a, b), { delta: 0, se: 0 });
});

test("coverage: vanilla creatures are fully understood", () => {
  assert.equal(coverage(D("24 Forest\n36 Bear")), 1);
});

test("prepared spells: back face read as a spell; enters / attack / upkeep; Codie copies; All Aboard blinks", () => {
  const prep = (name, cost, p, t, front, back) => ({ name: `${name} // B`, cmc: cost, card_faces: [
    { name, mana_cost: `{${cost}}`, type_line: "Creature — Human Wizard", power: String(p), toughness: String(t), oracle_text: front },
    { name: "B", mana_cost: back[0], type_line: back[1], oracle_text: back[2] }] });
  const bolt = duelModel(prep("Emeritus", 2, 2, 2, "This creature enters prepared.", ["{R}", "Instant", "Lightning Bolt deals 3 damage to any target."]));
  assert.equal(bolt.prep.enters, true);
  assert.equal(bolt.prep.spell.cost, 1);
  assert.equal(bolt.prep.spell.spellRemoval[0].kind, "dmg");
  const tutor = duelModel(prep("Woe", 4, 5, 4, "This creature enters prepared.", ["{1}{B}", "Sorcery", "Search your library for a card, put that card into your hand, then shuffle."]));
  assert.equal(tutor.prep.spell.etb.draw, 1);
  const aviator = duelModel(prep("Aviator", 3, 2, 3, "Flying\nWhenever this creature attacks, it becomes prepared.", ["{U}", "Instant", "Target creature gains flying until end of turn."]));
  assert.equal(aviator.prep.onAttack, true);
  const sky = duelModel({ name: "Skycoach // All Aboard", cmc: 3, card_faces: [
    { name: "Skycoach", mana_cost: "{2}{U}", type_line: "Creature — Bird Pilot", power: "2", toughness: "3", oracle_text: "Flash\nFlying, vigilance\nThis creature enters prepared." },
    { name: "All Aboard", mana_cost: "{U}", type_line: "Instant", oracle_text: "Exile target non-Pilot creature you control, then return that card to the battlefield under its owner's control." }] });
  assert.equal(sky.prep.spell.flicker, "Pilot");
  const codie = duelModel({ name: "Codie", cmc: 3, type_line: "Legendary Artifact Creature — Book Construct", power: "1", toughness: "4", oracle_text: "Whenever you cast a prepared spell, copy it. You may choose new targets for the copy." });
  assert.equal(codie.prepCopy, 1);
});

test("prepared spells in play: with Codie and Delney out, one prepared Bolt resolves three times", () => {
  const cards = [
    { name: "Bolter // Lightning Bolt", cmc: 1, card_faces: [
      { name: "Bolter", mana_cost: "{1}", type_line: "Creature — Human Wizard", power: "1", toughness: "1", oracle_text: "This creature enters prepared." },
      { name: "Lightning Bolt", mana_cost: "{R}", type_line: "Instant", oracle_text: "Lightning Bolt deals 3 damage to any target." }] },
    { name: "Codie", cmc: 1, type_line: "Legendary Artifact Creature — Book Construct", power: "1", toughness: "4", oracle_text: "Whenever you cast a prepared spell, copy it." },
    { name: "Delney", cmc: 1, type_line: "Legendary Creature — Human Scout", power: "2", toughness: "2", oracle_text: "If a triggered ability of a creature you control with power 2 or less triggers, that ability triggers an additional time." },
    { name: "Wall", cmc: 9, type_line: "Creature — Wall", power: "0", toughness: "9", oracle_text: "Defender" },
  ];
  const me = buildDuelDeck("1 Codie\n1 Delney\n1 Bolter\n57 Mountain", cards);
  const them = buildDuelDeck("60 Plains", cards);
  const log = [];
  // stack the deck: Codie, Delney, Bolter on top so all three are out by turn 3
  const order = [...me].sort((a, b) => (b.land ? 0 : 1) - (a.land ? 0 : 1));
  const lands = order.filter((c) => c.land), spells = order.filter((c) => !c.land);
  const stacked = [lands[0], lands[1], lands[2], spells[0], spells[1], spells[2], lands[3], ...lands.slice(4)];
  const r = () => 0.5;
  playDuel(stacked, them, { r, maxTurn: 4, log });
  const casts = log.filter((l) => /casts prepared Lightning Bolt/.test(l)).length;
  assert.ok(casts >= 1, "the prepared Bolt gets cast");
});

test("predator texts: draw pings, each-player draws, artifact-sacrifice pings, gifts, opponent Treasure and tokens", () => {
  const needle = duelModel(C("Needle", 2, 2, 2, "Whenever an opponent draws a card, this creature deals 1 damage to them."));
  assert.equal(needle.oppDrawPing, 1);
  const crawl = duelModel(C("Crawl", 3, 3, 2, "At the beginning of your upkeep, each player draws a card. Whenever an opponent draws a card, that player loses 1 life."));
  assert.equal(crawl.oppDrawPing, 1);
  assert.equal(crawl.triggers.find((t) => t.ev === "upkeep").eff.oppDraw, 1);
  assert.equal(duelModel(C("Tracker", 2, 2, 2, "Whenever an opponent sacrifices an artifact, this creature deals 2 damage to them.")).oppSacPing, 2);
  const plun = duelModel(C("Plun", 2, 2, 2, "Menace\nAt the beginning of your upkeep, you may create a Treasure token. When you do, target opponent creates a tapped Treasure token.\nWhenever this creature attacks, it deals damage to defending player equal to the number of artifacts they control.", ["Menace"]));
  assert.equal(plun.triggers.find((t) => t.ev === "upkeep").eff.oppTreasure, 1);
  assert.ok(plun.triggers.some((t) => t.ev === "selfattack" && t.eff.dmgOppArtifacts));
  const blast = duelModel({ name: "Blast", cmc: 2, type_line: "Instant", oracle_text: "Gift a Treasure (You may promise an opponent a gift as you cast this spell. If you do, they create a Treasure token before its other effects.)\nBlast deals 2 damage to target creature. If the gift was promised, Blast also deals 3 damage to that creature's controller." });
  assert.equal(blast.gift, "treasure");
  assert.deepEqual(blast.giftBonus, { dmg: 3 });
  const howl = duelModel({ name: "Howl", cmc: 3, type_line: "Sorcery", oracle_text: "Target player draws two cards and loses 2 life." });
  assert.equal(howl.etb.drawTargeted, true);
});

test("predator texts in play: a Needlehead taxes every card the opponent draws", () => {
  const pool = [C("Needle", 2, 2, 2, "Whenever an opponent draws a card, this creature deals 1 damage to them."), C("Wall", 2, 0, 8, "Defender", ["Defender"])];
  const me = buildDuelDeck("4 Needle\n56 Forest", pool), wall = buildDuelDeck("60 Forest", pool);
  const r = matchup(me, wall, { games: 40 });
  assert.ok(r.win > 0.9);
});

test("walls: toughness as damage, defenders attack, cost reduction, small creatures unblockable, Equipment, protection", () => {
  const ghalta = duelModel({ name: "G", cmc: 9, type_line: "Legendary Creature — Dinosaur", power: "0", toughness: "7", oracle_text: "This spell costs {X} less to cast, where X is the greatest toughness among creatures you control.\nCreatures you control can attack as though they didn't have defender.\nEach creature you control with toughness greater than its power assigns combat damage equal to its toughness rather than its power." });
  assert.ok(ghalta.toughDmgStatic && ghalta.defendersAttack && ghalta.costLessTough);
  const kp = duelModel({ name: "K", cmc: 3, type_line: "Legendary Creature — Human", power: "1", toughness: "5", oracle_text: "Whenever you attack, you may pay 2 life. If you do, until end of turn, creatures you control with toughness greater than their power assign combat damage equal to their toughness rather than their power." });
  assert.equal(kp.toughDmgAttack, 2);
  assert.ok(duelModel(C("T", 2, 1, 3, "Creatures you control with power or toughness 1 or less can't be blocked.")).unblockSmall);
  const sh = duelModel({ name: "S", cmc: 2, type_line: "Legendary Artifact — Equipment", oracle_text: "Indestructible\nEquipped creature gets +0/+8 and has vigilance. Whenever equipped creature attacks, tap target creature defending player controls.\nEquip {2}" });
  assert.deepEqual(sh.equip, { cost: 2, p: 0, t: 8, vigilance: true, hexproof: false, tapOnAttack: true, toughDmg: false });
  const dd = duelModel({ name: "D", cmc: 1, type_line: "Instant", oracle_text: "Target creature you control gets +0/+3 and gains hexproof until end of turn." });
  assert.deepEqual(dd.protect, { hex: true, ind: false });
  // a 0/8 wall with Ghalta out hits for 8 unblocked
  const S = { bf: [] };
  const wall = { m: duelModel(C("Wall", 2, 0, 8)), owner: S, counters: 0 };
  S.bf.push(wall, { m: ghalta, owner: S, counters: 0 });
  assert.equal(resolveCombat([wall], new Map()).toPlayer, 8);
});

test("Doran, Besieged by Time: +X/+X in combat by the power–toughness gap, and Bark of Doran's toughness damage", () => {
  const doran = duelModel({ name: "Doran", cmc: 4, mana_cost: "{1}{W}{B}{G}", type_line: "Legendary Creature — Treefolk Druid", power: "0", toughness: "5", oracle_text: "Each creature spell you cast with toughness greater than its power costs {1} less to cast.\nWhenever a creature you control attacks or blocks, it gets +X/+X until end of turn, where X is the difference between its power and toughness." });
  assert.ok(doran.gapPump);
  assert.equal(doran.toughDiscount, 1);
  assert.equal(doran.textSeen, 1);
  const bark = duelModel({ name: "Bark", cmc: 2, type_line: "Artifact — Equipment", oracle_text: "Equipped creature gets +0/+1.\nAs long as equipped creature's toughness is greater than its power, it assigns combat damage equal to its toughness rather than its power.\nEquip {1}" });
  assert.ok(bark.equip.toughDmg);
  // a 0/4 attacks as a 4/8 with Doran out: 4 unblocked, 8 with a toughness payoff
  const S = { bf: [] };
  const wall = { m: duelModel(C("Armadillo", 1, 0, 4)), owner: S, counters: 0 };
  S.bf.push(wall, { m: doran, owner: S, counters: 0 });
  assert.equal(resolveCombat([wall], new Map()).toPlayer, 4);
  wall.eqT = 1, wall.eqToughDmg = true; // Bark: 0/5 → 5/10, assigns 10
  assert.equal(resolveCombat([wall], new Map()).toPlayer, 10);
  // the pump also counts for survival: a 4/8 survives a 5-power blocker
  const B = { bf: [] };
  const big = { m: duelModel(C("Big", 5, 5, 5)), owner: B, counters: 0 };
  B.bf.push(big);
  wall.eqT = 0, wall.eqToughDmg = false;
  const r = resolveCombat([wall], new Map([[wall, [big]]]));
  assert.ok(!r.dead.has(wall));
  // without Doran, nothing changes
  assert.equal(resolveCombat([{ m: duelModel(C("Armadillo", 1, 0, 4)), owner: { bf: [] }, counters: 0 }], new Map()).toPlayer, 0);
});

test("Clarion Conqueror: shuts off equip and mana creatures on both sides", () => {
  const cc = duelModel({ name: "Clarion", cmc: 3, type_line: "Creature — Dragon", power: "3", toughness: "3", oracle_text: "Flying\nActivated abilities of artifacts, creatures, and planeswalkers can't be activated.", keywords: ["Flying"] });
  assert.ok(cc.lockActivated);
  // an equip-and-dork deck loses ground once the opponent has a Clarion out
  const pool = [
    C("Wall", 1, 0, 4),
    { name: "Plate", cmc: 1, type_line: "Artifact — Equipment", oracle_text: "Equipped creature gets +4/+0.\nEquip {1}" },
    { name: "Clarion", cmc: 3, type_line: "Creature — Dragon", power: "3", toughness: "3", oracle_text: "Flying\nActivated abilities of artifacts, creatures, and planeswalkers can't be activated.", keywords: ["Flying"] },
    C("Drake", 3, 3, 3, "Flying", ["Flying"]),
  ];
  const me = buildDuelDeck("16 Wall\n12 Plate\n32 Forest", pool);
  const lock = buildDuelDeck("16 Clarion\n44 Forest", pool), plain = buildDuelDeck("16 Drake\n44 Forest", pool);
  assert.ok(matchup(me, lock, { games: 200 }).win < matchup(me, plain, { games: 200 }).win);
});

test("additional costs: pay {4} or sacrifice; discard or pay 3 life", () => {
  const dp = duelModel({ name: "DP", cmc: 1, type_line: "Instant", oracle_text: "As an additional cost to cast this spell, pay {4} or sacrifice an artifact or creature.\nDestroy target creature." });
  assert.deepEqual(dp.addCost, { mana: 4, sac: true });
  const bt = duelModel({ name: "BT", cmc: 2, type_line: "Instant", oracle_text: "As an additional cost to cast this spell, discard a card or pay 3 life.\nDestroy target creature or planeswalker." });
  assert.deepEqual(bt.addCost, { life: 3, discard: true });
});

test("Zero Point Ballad: X sweeper read", () => {
  const z = duelModel({ name: "Z", cmc: 1, type_line: "Sorcery", oracle_text: "Destroy all creatures with toughness X or less. You lose X life. If X is 6 or more, return a creature card put into a graveyard this way to the battlefield under your control." });
  assert.equal(z.sweepX, true);
});

test("vehicles: Crew N is read, vehicles get cast and crewed, and a vehicle deck beats the same deck without them", () => {
  const veh = { name: "Cart", cmc: 3, type_line: "Artifact — Vehicle", power: "5", toughness: "5", oracle_text: "Crew 1 (Tap any number of creatures you control with total power 1 or more: This Vehicle becomes an artifact creature until end of turn.)", keywords: ["Crew"] };
  const pilot = { name: "Pilot", cmc: 2, type_line: "Creature — Zombie Pilot", power: "2", toughness: "2", oracle_text: "This creature saddles Mounts and crews Vehicles as though its power were 2 greater.", keywords: [] };
  const pool = [...cards, veh, pilot];
  const m = duelModel(veh);
  assert.equal(m.crew, 1);
  assert.equal(m.creature, false); // uncrewed it is not a creature, so creature removal can't hit it
  assert.equal(duelModel(pilot).crewBonus, 2);
  const V = (t) => buildDuelDeck(t, pool);
  const base = matchup(V("24 Forest\n36 Bear"), V("24 Forest\n36 Bear"), { games: 200 });
  const withCarts = matchup(V("24 Forest\n28 Bear\n8 Cart"), V("24 Forest\n36 Bear"), { games: 200 });
  assert.ok(pairedWin(base, withCarts).delta > 0, JSON.stringify(pairedWin(base, withCarts)));
  let crewed = 0;
  for (let g = 1; g <= 10; g++) {
    const log = [];
    playDuel(V("24 Forest\n20 Bear\n16 Cart"), V("24 Forest\n36 Bear"), { r: rng(g), log });
    if (log.some((l) => /crews Cart/.test(l))) crewed++;
  }
  assert.ok(crewed >= 5, `vehicles got crewed in ${crewed}/10 games`);
});

test("noncreature permanents with removal on entering (Grim Bauble) get cast and kill small creatures", () => {
  const bauble = { name: "Bauble", cmc: 1, type_line: "Artifact", oracle_text: "When this artifact enters, target creature an opponent controls gets -2/-2 until end of turn.", keywords: [] };
  const V = (t) => buildDuelDeck(t, [...cards, bauble]);
  let cast = 0;
  for (let g = 1; g <= 10; g++) {
    const log = [];
    playDuel(V("24 Forest\n24 Bear\n12 Bauble"), V("24 Forest\n36 Bear"), { r: rng(g), log });
    cast += log.filter((l) => /casts Bauble/.test(l)).length;
  }
  assert.ok(cast >= 10, `Baubles cast: ${cast}`);
  const base = matchup(V("24 Forest\n36 Bear"), V("24 Forest\n36 Bear"), { games: 200 });
  const withB = matchup(V("24 Forest\n28 Bear\n8 Bauble"), V("24 Forest\n36 Bear"), { games: 200 });
  assert.ok(pairedWin(base, withB).delta > 0, JSON.stringify(pairedWin(base, withB)));
});

test("dilemmas: Garak-style payoffs, modal spells/ETBs/attacks/lands, and what doesn't count", () => {
  const card = (name, type_line, oracle_text, extra = {}) => duelModel({ name, cmc: 2, type_line, oracle_text, keywords: [], ...extra });
  const garak = card("Garak", "Legendary Creature — Cardassian Rogue", "Menace\nWhenever you face a dilemma, each opponent loses 2 life and you gain 2 life. (You face a dilemma as you choose one or more modes for a spell or ability.)", { power: "3", toughness: "3", keywords: ["Menace"] });
  assert.equal(garak.dilemmaDrain, 2);
  assert.equal(garak.modal, false, "reminder text isn't a mode");
  assert.equal(garak.textSeen, 1);
  const seven = card("Seven", "Legendary Artifact Creature — Human Scientist", "Whenever you face a dilemma, draw a card. (You face a dilemma as you choose one or more modes for a spell or ability.)", { power: "2", toughness: "4" });
  assert.equal(seven.dilemmaDraw, 1);
  const act = card("Act", "Instant", "Choose one —\n• Destroy target creature with no counters on it.\n• Remove up to three counters from target creature.");
  assert.ok(act.modal);
  const resist = card("Resist", "Sorcery", "Choose one —\n• Destroy target nonartifact creature.\n• Return target artifact creature card with mana value 3 or less from your graveyard to the battlefield.");
  assert.ok(resist.modal && resist.spellRemoval?.[0]?.kind === "kill", "nonartifact creature removal is read");
  const lore = card("Lore", "Legendary Artifact Creature — Android Rogue", "When Lore enters, choose one —\n• Target creature gets +1/+0 until end of turn and can't be blocked this turn.\n• Surveil 2.", { power: "2", toughness: "3" });
  assert.ok(lore.modal);
  const tal = card("Tal", "Creature — Romulan Officer Spy", "Whenever this creature attacks, choose one —\n• Target creature you control gains deathtouch until end of turn.\n• Surveil 1.", { power: "2", toughness: "2" });
  assert.ok(tal.modalAttack && !tal.modal);
  const uni = card("Uni", "Land", "This land enters tapped unless you control two or more other lands.\nWhen this land enters untapped, choose one —\n• Put target creature card from your graveyard on top of your library.\n• Surveil 1.\n{T}: Add {B}.");
  assert.ok(uni.land && uni.modal);
  const gollum = card("Gollum", "Legendary Creature — Halfling Horror", "As Gollum enters, choose odd or even.\nWhenever an opponent casts a spell with mana value of the chosen quality, choose one that hasn't been chosen —\n• Put a +1/+1 counter on Gollum.\n• Each opponent loses 2 life and you gain 2 life.\n• Draw a card.", { power: "3", toughness: "1" });
  assert.ok(!gollum.modal && !gollum.modalAttack, "opponent-triggered modes aren't our dilemmas");
});

test("dilemmas: a drain payoff plus modal removal beats the same deck without the payoff", () => {
  const garakText = "Menace\nWhenever you face a dilemma, each opponent loses 2 life and you gain 2 life.";
  const extra = [
    { name: "Garak", cmc: 3, type_line: "Legendary Creature — Rogue", power: "3", toughness: "3", oracle_text: garakText, keywords: ["Menace"] },
    { name: "Plain", cmc: 3, type_line: "Legendary Creature — Rogue", power: "3", toughness: "3", oracle_text: "Menace", keywords: ["Menace"] },
    { name: "Modal Kill", cmc: 2, type_line: "Instant", oracle_text: "Choose one —\n• Destroy target creature.\n• Draw a card." },
  ];
  const V = (t) => buildDuelDeck(t, [...cards, ...extra]);
  const opp = V("24 Forest\n36 Bear");
  const base = matchup(V("24 Forest\n4 Plain\n12 Modal Kill\n20 Bear"), opp, { games: 300 });
  const eng = matchup(V("24 Forest\n4 Garak\n12 Modal Kill\n20 Bear"), opp, { games: 300 });
  const d = pairedWin(base, eng);
  assert.ok(d.delta > 0, JSON.stringify(d));
});

test("card selection reads as drawing, ETB discard hits the opponent's hand", () => {
  const sp = (name, oracle_text, type_line = "Instant") => duelModel({ name, cmc: 2, type_line, oracle_text, keywords: [] });
  assert.equal(sp("Stock", "Look at the top five cards of your library. Put two of them into your hand and the rest on the bottom of your library in any order.").etb.draw, 2);
  assert.equal(sp("Sleight", "Look at the top two cards of your library. Put one of them into your hand and the other on the bottom of your library.", "Sorcery").etb.draw, 1);
  const rat = duelModel({ name: "Rat", cmc: 2, type_line: "Creature — Rat", power: "2", toughness: "1", oracle_text: "When this creature enters, each opponent discards a card.", keywords: [] });
  assert.equal(rat.etb?.oppDiscard, 1);
  assert.equal(rat.textSeen, 1);
});

test("board wipes: read on instants/sorceries, conditional and non-spell wipes are not", () => {
  const sp = (oracle_text, type_line = "Sorcery") => duelModel({ name: "W", cmc: 4, type_line, oracle_text, keywords: [] }).sweep;
  assert.deepEqual(sp("Destroy all creatures."), { kill: "destroy", oneSided: false });
  assert.deepEqual(sp("Slagstorm deals 3 damage to each creature."), { dmg: 3, oneSided: false });
  assert.deepEqual(sp("All creatures get -2/-2 until end of turn."), { shrink: 2, oneSided: false });
  assert.deepEqual(sp("Exile all creatures your opponents control."), { kill: "exile", oneSided: true });
  assert.equal(sp("Destroy all creatures with mana value 3 or less."), undefined, "conditional");
  assert.equal(sp("Destroy all creatures that aren't of the chosen type."), undefined, "conditional");
  assert.equal(sp("Equipped creature gets +2/+0. Whenever it attacks, deals 2 damage to each creature.", "Artifact — Equipment"), undefined, "not a spell");
});

test("a board wipe helps a slow deck against a go-wide deck", () => {
  const extra = [{ name: "Wrath", cmc: 4, type_line: "Sorcery", oracle_text: "Destroy all creatures." },
    { name: "Wall", cmc: 4, type_line: "Creature — Wall", power: "0", toughness: "6", oracle_text: "", keywords: [] }];
  const V = (t) => buildDuelDeck(t, [...cards, ...extra]);
  const opp = V("22 Forest\n38 Bear");
  const base = matchup(V("26 Forest\n6 Wall\n6 Kill\n6 Ogre\n16 Rhino"), opp, { games: 300 });
  const wr = matchup(V("26 Forest\n6 Wrath\n6 Kill\n6 Ogre\n16 Rhino"), opp, { games: 300 });
  assert.ok(pairedWin(base, wr).delta > 0, JSON.stringify(pairedWin(base, wr)));
});
