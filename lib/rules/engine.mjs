/**
 * Rules engine: a two-player Magic game run by the Comprehensive Rules (CR, 2026-09-25 edition).
 *
 * What is implemented, by rule:
 *   103.8a  the player who goes first skips their first draw
 *   104.3a/b, 704.5a/b/c  losing: 0 life, drawing from an empty library, 10 poison; both at once = draw (104.4a)
 *   117     priority: active player first; casting keeps priority (117.3c); both pass in succession →
 *           top of stack resolves, or the step ends (117.4); responses resolve first (117.7)
 *   302.6   summoning sickness; 702.10 haste
 *   305.2   one land per turn (more with "play an additional land")
 *   307.1   sorcery timing: own main phase, empty stack; 117.1a / 702.8 instants and flash any time with priority
 *   405     the stack (last in, first out)
 *   500–514 turn structure: untap (no priority, 502.4), upkeep, draw, main, beginning of combat, declare
 *           attackers (508), declare blockers (509), first-strike and regular combat damage (510.4), end of
 *           combat, second main, end step, cleanup (discard to 7, 514.1; damage and "until end of turn" end, 514.2)
 *   508.8   no attackers → blockers and damage steps are skipped
 *   509.1   blocking restrictions: flying/reach (702.9b, 702.17), menace (702.111b), can't be blocked, can't block
 *   510.1   combat damage: unblocked → player; blocked → divided among blockers (lethal first), trample over
 *           (702.19b); deathtouch makes 1 lethal (702.2c); lifelink (702.15b); a removed blocker leaves the
 *           attacker blocked (509.1h) — it deals no damage unless it has trample
 *   601.2   casting: modes and targets chosen, costs paid, the spell goes on the stack; "when you cast" triggers
 *   603.3b  triggered abilities go on the stack the next time a player would get priority, active player's first
 *           (so the non-active player's resolve first)
 *   608.2b  a spell or ability whose targets are all illegal doesn't resolve; 608.3 permanent spells enter
 *   615     prevention: fogs
 *   701.6   countering: the spell goes to its owner's graveyard
 *   702.11  hexproof (opponents can't target); 702.12 indestructible (not destroyed)
 *   704.5f/g/h/j  state-based actions: toughness 0, lethal damage, deathtouch damage, legend rule
 *
 * Simplified (flagged): mana is generic (colors aren't checked — same as the old sim); continuous-effect layers
 * (613) are reduced to +N/+N counters and until-end-of-turn bonuses; copy effects and replacement effects
 * other than prevention aren't modelled. Planeswalkers: loyalty, loyalty abilities (606), attacks and combat damage (120.3c), 704.5i.
 *
 * Decisions (what to cast, attack, block, target, respond with) come from an agent object; see lib/rules/agent.mjs.
 */

import { canPay, payCost, sources } from "./mana.mjs";

export const STEPS = ["untap", "upkeep", "draw", "main1", "beginCombat", "declareAttackers", "declareBlockers", "firstStrikeDamage", "combatDamage", "endCombat", "main2", "end", "cleanup"];
const MAIN = new Set(["main1", "main2"]);

/* ---------------- characteristics ---------------- */
export const isCreature = (o) => !!(o.m.creature || o.crewed || o.animated);
export const power = (o) => Math.max(0, (o.animated ? o.animated.p : o.m.power ?? 0) + (o.counters ?? 0) + (o.temp ?? 0) + (o.eqP ?? 0) - (o.shrink ?? 0));
export const toughness = (o) => (o.animated ? o.animated.t : o.m.toughness ?? 0) + (o.counters ?? 0) + (o.tempT ?? 0) + (o.eqT ?? 0) - (o.shrink ?? 0);
const has = (o, k) => !!(o.m[k] || o.grant?.[k] || o.eqGrant?.[k]);
export const hexproof = (o) => has(o, "hexproof") || !!o.hexTemp;
export const indestructible = (o) => has(o, "indestructible") || !!o.indTemp;
export const objValue = (o) => (o.m.value ?? 1) + (o.counters ?? 0) * 0.7 + (o.token ? -0.5 : 0);
const isInstantSpeed = (m) => !!(m.instant || m.flash);
const costOf = (m) => m.cost ?? 0;

/* ---------------- game creation ---------------- */
export function newGame(deck0, deck1, { agents, r = Math.random, log = null, maxTurn = 20 } = {}) {
  let nextId = 1;
  const mkPlayer = (name, deck, agent) => ({
    name, life: 20, poison: 0, agent,
    lib: deck.map((m) => ({ id: nextId++, m })), hand: [], grave: [], exile: [], bf: [],
    landPlayed: 0, treasures: 0, junk: 0, sacThisTurn: 0, drewEmpty: false, drawsThisTurn: 0, lost: false,
    get landsOut() { return this.bf.filter((o) => o.m.land).length; },
  });
  const G = { P: [mkPlayer(0, deck0, agents[0]), mkPlayer(1, deck1, agents[1])], active: 0, turn: 0, step: "untap", stack: [], pending: [],
    r, log, maxTurn, ended: false, winner: null, reason: null, prevent: { all: false, side: new Set(), player: new Set() }, preventUntil: new Map(), newId: () => nextId++, actions: 0 };
  G.P[0].opp = G.P[1]; G.P[1].opp = G.P[0];
  for (const S of G.P) draw(G, S, 7, true);
  for (const S of G.P) S.agent?.mulligan?.(G, S);
  for (const S of G.P) for (const c of S.hand.filter((c) => c.m.leylineStart)) { S.hand.splice(S.hand.indexOf(c), 1); enter(G, S, c); } // 103.6a: Leylines
  return G;
}
const L = (G, ...x) => G.log && G.log.push(x.join(" "));

/* ---------------- zones ---------------- */
export function draw(G, S, n = 1, opening = false) {
  for (let i = 0; i < n; i++) {
    if (!S.lib.length) { S.drewEmpty = true; continue; } // 704.5b, checked as a state-based action
    S.hand.push(S.lib.shift());
    if (!opening) {
      S.drawsThisTurn++;
      if (S.drawsThisTurn === 2) event(G, "draw2", { S });
    }
  }
}
export function enter(G, S, card, { token = false, tapped = false, m = card?.m } = {}) {
  const o = { id: G.newId(), card, m, owner: S, tapped, sick: true, enteredTurn: G.turn, damage: 0, dtDamage: false, counters: 0, temp: 0, tempT: 0, shrink: 0, token, eqP: 0, eqT: 0, ts: G.newId() };
  if (m.pw) o.loyalty = m.pw.loyalty; // 306.5b
  S.bf.push(o);
  if (m.land) event(G, "land", { S, o });
  else {
    if (m.etb?.any || m.etb?.removal?.length) queueTrigger(G, S, o, m.etb, { ev: "etb" });
    if (isCreature(o)) event(G, "creature", { S, o });
  }
  return o;
}
export function makeToken(G, S, p, t = Math.max(1, p), extra = {}) {
  return enter(G, S, null, { token: true, m: { name: "token", creature: true, power: p, toughness: t, triggers: [], types: [], value: Math.max(1, p), ...extra } });
}
/** Leaves the battlefield. how: "dies" (destroyed / sacrificed / state-based), "exile", "hand". */
export function leave(G, o, how = "dies", { sacrificed = false } = {}) {
  const S = o.owner;
  const i = S.bf.indexOf(o);
  if (i < 0) return false;
  S.bf.splice(i, 1);
  for (const e of S.bf) if (e.attachedTo === o) e.attachedTo = null; // equipment stays, unattached (704.5n)
  if (o.attachedTo) { o.attachedTo.eqP -= o.m.equip?.p ?? 0; o.attachedTo.eqT -= o.m.equip?.t ?? 0; const h = o.attachedTo; o.attachedTo = null; refreshEqGrant(h); }
  if (o.attacking) o.attacking = false;
  if (!o.token && o.card) (how === "hand" ? S.hand : how === "exile" ? S.exile : S.grave).push(o.card);
  if (how === "dies") {
    if (o.m.dies?.any) queueTrigger(G, S, o, o.m.dies, { ev: "selfdies" });
    event(G, "dies", { S, o, sacrificed });
  }
  return true;
}
export const destroy = (G, o) => (indestructible(o) ? false : leave(G, o, "dies")); // 702.12b
export const sacrifice = (G, o) => { o.owner.sacThisTurn = (o.owner.sacThisTurn ?? 0) + 1; return leave(G, o, "dies", { sacrificed: true }); };
/** Sacrifice one artifact token (Clue, Map, Lander, Food …): an artifact and a token for "whenever you sacrifice" triggers. */
export function sacJunk(G, S) {
  if (S.junk <= 0) return false;
  S.junk--; S.sacThisTurn = (S.sacThisTurn ?? 0) + 1;
  event(G, "sacArtifact", { S, token: true });
  return true;
}
/** The cheapest thing to sacrifice for a cost: an artifact token, then a creature token, then the least valuable creature. */
export function sacFodder(G, S, { artifactOk = true } = {}) {
  if (artifactOk && S.junk > 0) return "junk";
  const cr = S.bf.filter(isCreature).sort((a, b) => (b.token - a.token) || objValue(a) - objValue(b));
  return cr[0] ?? null;
}
const paySac = (G, S, f) => (f === "junk" ? sacJunk(G, S) : f ? sacrifice(G, f) : false);

/* ---------------- mana (605: mana abilities don't use the stack) ---------------- */
export function manaAvailable(S, G) {
  return (G ? sources(S, G).length : S.bf.filter((o) => !o.tapped && (o.m.land || (o.m.dork && !(o.sick && o.m.creature)))).length + S.treasures);
}
/** 101.2 / Clarion Conqueror: activated abilities of artifacts, creatures and planeswalkers can't be activated. */
export const abilitiesLocked = (G) => G.P.some((P) => P.bf.some((o) => o.m.lockActivated));
/** A card's cost with colors (202.1); models without a parsed cost pay their mana value as generic. */
/** 601.2f: cost reductions that depend on the game (spells in your graveyard, your biggest Elemental). */
export function reduction(G, S, m) {
  const r = m.costReduce;
  if (!r || !S) return 0;
  if (r.kind === "grave") return S.grave.filter((c) => c.m.spell).length;
  if (r.kind === "forests") return S.bf.filter((o) => o.m.land && (o.m.mana?.types ?? []).includes("Forest")).length;
  if (r.kind === "elemMV") return Math.max(0, ...S.bf.filter((o) => isCreature(o) && (o.m.types ?? []).includes("Elemental")).map((o) => o.m.cost ?? 0));
  return 0;
}
export const costFor = (G, S, m) => { const c = costObj(m); const r = reduction(G, S, m); return r ? { ...c, generic: Math.max(0, c.generic - r) } : c; };
export const costObj = (m) => { const c = m.manaCost && (m.manaCost.generic + m.manaCost.pips.length > 0 || !(m.cost > 0)) ? m.manaCost : { generic: m.cost ?? 0, pips: [] }; return m.spell ? { ...c, spell: true } : c; };
/** Pay a cost: a number (generic) or { generic, pips }. Colored pips need sources of those colors (106, 605). */
export function pay(G, S, cost) { return payCost(S, G, cost, () => { S.sacThisTurn = (S.sacThisTurn ?? 0) + 1; event(G, "sacArtifact", { S, token: true }); }); }
export const canAfford = (G, S, cost) => canPay(S, G, cost);

/* ---------------- triggers (603) ---------------- */
function queueTrigger(G, S, src, eff, ctx = {}) { G.pending.push({ kind: "trigger", controller: S, src, eff, ctx, id: G.newId() }); }

/** Something happened: find every triggered ability that listens for it (603.2). */
export function event(G, ev, ctx) {
  const { S } = ctx;
  const dil = ev === "dilemma";
  for (const P of G.P) for (const o of [...P.bf]) {
    if (!o.m.triggers?.length && !(dil && (o.m.dilemmaDrain || o.m.dilemmaDraw))) continue;
    for (const t of o.m.triggers ?? []) {
      const mine = P === S;
      let fire = false;
      if (ev === "cast" && t.ev === "cast" && mine) fire = t.kind === "any" || t.kind === ctx.kind || (t.kind === "noncreature" && ctx.kind === "spell") || (t.kind === "creature" && ctx.kind === "creature");
      else if (ev === "land" && t.ev === "land" && mine) fire = true;
      else if (ev === "creature" && t.ev === "creature" && mine) fire = (!t.another || ctx.o !== o) && (!t.nontoken || !ctx.o.token) && (!t.tribe || (ctx.o.m.types ?? []).includes(t.tribe));
      else if (ev === "dies" && t.ev === "sac") {
        const right = t.what === "artifact" ? false : t.what === "token" ? !!ctx.o.token : true;
        fire = right && (t.dies ? (t.theirs ? true : mine) : mine && ctx.sacrificed) && (!t.another || ctx.o !== o) && (!t.dtOnly || has(ctx.o, "deathtouch"));
      } else if (ev === "sacArtifact" && t.ev === "sac" && mine) fire = t.what === "artifact" || t.what === "any" || (t.what === "token" && ctx.token);
      else if (ev === t.ev && mine && ["upkeep", "end", "attack", "lifegain", "draw2", "connect"].includes(ev)) fire = true;
      else if (ev === "selfattack" && t.ev === "selfattack") fire = ctx.o === o;
      else if (ev === "selfconnect" && t.ev === "selfconnect") fire = ctx.o === o;
      if (fire) queueTrigger(G, P, o, t.eff, { ev, ...ctx, trigger: t });
    }
    if (ev === "dilemma" && P === S && (o.m.dilemmaDrain || o.m.dilemmaDraw)) queueTrigger(G, P, o, { dmg: o.m.dilemmaDrain ?? 0, gain: o.m.dilemmaDrain ?? 0, draw: o.m.dilemmaDraw ?? 0, any: 1 }, { ev });
  }
}

/** 603.3b: active player's triggers go on the stack first, so the non-active player's resolve first. */
export function flushTriggers(G) {
  if (!G.pending.length) return;
  const ap = G.P[G.active];
  const order = [...G.pending.filter((t) => t.controller === ap), ...G.pending.filter((t) => t.controller !== ap)];
  G.pending = [];
  for (const t of order) {
    if (t.eff?.removal?.length) t.target = t.controller.agent.chooseTarget?.(G, t.controller, { removal: t.eff.removal[0], src: t.src }) ?? null; // 603.3d
    G.stack.push(t);
  }
}

/* ---------------- state-based actions (704) ---------------- */
export function sba(G) {
  for (let guard = 0; guard < 50; guard++) {
    let changed = false;
    const losers = G.P.filter((S) => !S.lost && (S.life <= 0 || S.drewEmpty || S.poison >= 10)); // 704.5a/b/c
    if (losers.length) {
      for (const S of losers) S.lost = true;
      G.ended = true;
      G.winner = losers.length === 2 ? null : losers[0].opp.name; // 104.4a
      G.reason = losers[0].drewEmpty ? "decked" : losers[0].poison >= 10 ? "poison" : "life";
      return;
    }
    for (const S of G.P) for (const o of [...S.bf]) {
      if (!isCreature(o)) continue;
      if (toughness(o) <= 0) { leave(G, o, "dies"); changed = true; continue; } // 704.5f
      if ((o.damage >= toughness(o) || (o.dtDamage && o.damage > 0)) && !indestructible(o)) { leave(G, o, "dies"); changed = true; } // 704.5g/h
    }
    for (const S of G.P) for (const o of [...S.bf]) if (o.m.pw && o.loyalty <= 0) { leave(G, o, "dies"); changed = true; } // 704.5i
    for (const S of G.P) { // 704.5j legend rule: keep the newest
      const seen = new Map();
      for (const o of [...S.bf].sort((a, b) => b.ts - a.ts)) {
        if (!o.m.legend) continue;
        if (seen.has(o.m.name)) { leave(G, o, "dies"); changed = true; } else seen.set(o.m.name, o);
      }
    }
    if (!changed) return;
  }
}

/* ---------------- damage and life ---------------- */
export function loseLife(G, S, n) { if (n > 0) S.life -= n; }
export function gainLife(G, S, n) { if (n > 0) { S.life += n; event(G, "lifegain", { S, n }); } }
function damageCreature(G, o, n, src) {
  if (n <= 0 || !o.owner.bf.includes(o)) return;
  o.damage += n;
  if (src && has(src, "deathtouch")) o.dtDamage = true;
}

/* ---------------- targeting ---------------- */
const condOk = (o, c = {}) => (c.toughMin == null || toughness(o) >= c.toughMin) && (c.mv == null || costOf(o.m) <= c.mv) && (c.power == null || power(o) <= c.power) && (c.powerMin == null || power(o) >= c.powerMin) && (!c.tapped || o.tapped) && (!c.flying || has(o, "flying"));
/** Is a target still legal (608.2b)? */
export function legalTarget(G, caster, tgt, what) {
  if (!tgt) return false;
  if (tgt.kind === "spell") return G.stack.includes(tgt) && counterMatches(what, tgt);
  if (tgt === "opp" || tgt === "me") return true;
  if (!tgt.owner?.bf.includes(tgt)) return false;
  if (tgt.owner !== caster && hexproof(tgt)) return false; // 702.11b
  if (what?.kind && what.kind !== "bite" && what.kind !== "fight" && !isCreature(tgt) && !(what.pw && tgt.m.pw)) return false;
  if (what?.cond && !condOk(tgt, what.cond)) return false;
  return true;
}
function counterMatches(c, item) {
  if (!c || item.kind !== "spell") return false;
  const m = item.card.m;
  if (c.only === "noncreature" && m.creature) return false;
  if (c.only === "creature" && !m.creature) return false;
  if (c.only === "instant or sorcery" && !m.spell) return false;
  if (c.mv != null) {
    if (c.mvDir === "exact" && costOf(m) !== c.mv) return false;
    if (c.mvDir === "or less" && costOf(m) > c.mv) return false;
    if (c.mvDir === "or greater" && costOf(m) < c.mv) return false;
  }
  return true;
}
export const canCounter = (cardM, item) => !!cardM.counter && counterMatches(cardM.counter, item);

/* ---------------- effects ---------------- */
const JACE_TOKEN = { name: "Jace token", jaceToken: true, legend: false, triggers: [], value: 2, pw: { loyalty: 0, abil: [{ cost: -1, eff: { any: 0 }, read: false }, { cost: -3, eff: { draw: 1, any: 1 }, read: true }] } };
/** Pinnacle Starcage: exile every artifact and creature with mana value N or less (artifact tokens too). */
function sweepSmall(G, n) {
  for (const P of G.P) {
    for (const o of [...P.bf].filter((o) => (isCreature(o) || o.m.artifact || o.m.equip) && !o.m.land && (o.token ? 0 : o.m.cost ?? 0) <= n)) leave(G, o, "exile");
    P.junk = 0; P.treasures = 0;
  }
}
/** "may search their library for a basic land card, put it onto the battlefield tapped" — they always do. */
function giveBasic(G, P, n = 1) {
  for (let i = 0; i < n; i++) { const k = P.lib.findIndex((c) => c.m.mana?.basic); if (k >= 0) enter(G, P, P.lib.splice(k, 1)[0], { tapped: true }); }
}
function applyRemoval(G, S, rem, tgt, src) {
  const T = S.opp;
  if (rem.needLands && S.landsOut < rem.needLands) return false; // "if you control six or more lands" (Vraska)
  if (rem.kind === "edict") {
    const pick = T.agent.chooseSacrifice?.(G, T) ?? T.bf.filter(isCreature).sort((a, b) => objValue(a) - objValue(b))[0];
    if (pick) sacrifice(G, pick);
    return true;
  }
  if (tgt === "opp") { if (rem.kind === "dmg" && !G.prevent.player.has(T.name) && !G.preventUntil.has(T.name)) loseLife(G, T, rem.n); return true; }
  if (!legalTarget(G, S, tgt, rem)) return false;
  if (rem.kind === "kill") destroy(G, tgt);
  else if (rem.kind === "dmg") damageCreature(G, tgt, rem.n, null);
  else if (rem.kind === "shrink") tgt.shrink += rem.n;
  else if (rem.kind === "bite" || rem.kind === "fight") {
    const mine = S.bf.filter(isCreature).sort((a, b) => power(b) - power(a))[0];
    if (!mine) return false;
    damageCreature(G, tgt, power(mine), mine);
    if (rem.kind === "fight") damageCreature(G, mine, power(tgt), tgt);
  }
  return true;
}
/** Resolve a text effect (an ETB, trigger, or a spell's non-targeted part) for S. */
export function resolveEffect(G, S, eff, src, ctx = {}) {
  if (!eff) return;
  const T = S.opp;
  if (eff.dmg) loseLife(G, T, eff.dmg);
  if (eff.oppDraw) draw(G, T, eff.oppDraw);
  if (eff.oppTreasure) T.treasures += eff.oppTreasure;
  for (const p of eff.oppTokens ?? []) makeToken(G, T, p);
  for (let i = 0; i < (eff.oppDiscard ?? 0); i++) {
    const j = T.agent.chooseDiscard?.(G, T) ?? T.hand.reduce((b, c, k) => (!c.m.land && (b < 0 || costOf(c.m) > costOf(T.hand[b].m)) ? k : b), -1);
    if (j >= 0) T.grave.push(T.hand.splice(j, 1)[0]);
  }
  if (eff.draw) eff.drawTargeted && S.agent.aimDrawAtOpponent?.(G, S, eff) ? (draw(G, T, eff.draw), loseLife(G, T, eff.targetLose ?? 0)) : draw(G, S, eff.draw);
  if (eff.drawAmount && ctx.amount) draw(G, S, ctx.amount);
  for (const p of eff.tokens ?? []) makeToken(G, S, p);
  S.treasures += eff.treasure ?? 0;
  S.junk += eff.junk ?? 0;
  if (eff.gain) gainLife(G, S, eff.gain);
  if (eff.counterSelf && src && S.bf.includes(src)) src.counters += eff.counterSelf;
  if (eff.counterTarget) { const b = S.agent.choosePumpTarget?.(G, S) ?? S.bf.filter(isCreature).sort((a, b) => power(b) - power(a))[0]; if (b) b.counters += eff.counterTarget; }
  if (eff.tempPump) { const b = S.bf.filter(isCreature).sort((a, b) => power(b) - power(a))[0]; if (b) b.temp += eff.tempPump; }
  for (let i = 0; i < (eff.ramp ?? 0); i++) { const k = S.lib.findIndex((c) => c.m.land); if (k >= 0) enter(G, S, S.lib.splice(k, 1)[0], { tapped: true }); }
  for (let i = 0; i < (eff.reanimate ?? 0); i++) {
    const k = S.grave.reduce((b, c, j) => (c.m.creature && (b < 0 || (c.m.value ?? 0) > (S.grave[b].m.value ?? 0)) ? j : b), -1);
    if (k >= 0) enter(G, S, S.grave.splice(k, 1)[0]);
  }
  if (eff.removal?.length) for (const rem of eff.removal) if (applyRemoval(G, S, rem, ctx.target, src)) break;
  if (eff.loseSelf) loseLife(G, S, eff.loseSelf);
  if (eff.empower) { // 701.xx Empower Jace
    let j = S.bf.find((o) => o.token && o.m.jaceToken);
    if (!j) j = enter(G, S, null, { token: true, m: JACE_TOKEN });
    j.loyalty = (j.loyalty ?? 0) + eff.empower;
  }
  if (eff.sweepSmall != null && ctx.ev === "etb") sweepSmall(G, eff.sweepSmall);
  if (eff.sunder && ctx.ev === "etb") for (const P of G.P) for (const o of [...P.bf].filter((o) => isCreature(o) && !(o.m.types ?? []).includes("Elemental"))) leave(G, o, "hand"); // Sunderflock
  if (eff.etbTap) for (const o of T.bf.filter((o) => isCreature(o) && !o.tapped).sort((a, b) => power(b) - power(a)).slice(0, eff.etbTap)) o.tapped = true;
  if (eff.pursuit && S.sacThisTurn > 0) { const a = (G.attackers ?? []).filter((o) => o.attacking && S.bf.includes(o)).sort((x, y) => power(y) - power(x))[0]; if (a) a.counters += S.sacThisTurn; }
  if (eff.etbSacDraw) { const f = sacFodder(G, S); if (f && (f === "junk" || f.token)) { paySac(G, S, f); draw(G, S, 1); S.treasures += 1; } }
  if (eff.bounce && ctx.target?.owner && ctx.target.owner !== S && legalTarget(G, S, ctx.target, null)) leave(G, ctx.target, "hand");
}

/* ---------------- casting (601.2) and resolving (608) ---------------- */
export function canCastNow(G, S, card) {
  const m = card.m;
  if (m.land) return false;
  if (!canPay(S, G, costFor(G, S, m))) return false;
  if (m.sacCost && !S.bf.some(isCreature)) return false; // can't pay the additional cost
  if (m.needsSac && !sacFodder(G, S)) return false; // "sacrifice an artifact or creature" (601.2h)
  if (m.addCost?.sac && m.addCost.mana != null && !sacFodder(G, S) && !canPay(S, G, { ...costObj(m), generic: costObj(m).generic + m.addCost.mana })) return false; // pay {4} or sacrifice
  if (isInstantSpeed(m)) return true; // 117.1a / 702.8a
  return G.active === S.name && MAIN.has(G.step) && !G.stack.length; // 307.1
}
/** action: { type: "cast", card, target?, mode? } — mode: "removal:i" | "effect" | undefined (all) */
export function cast(G, S, action) {
  const { card } = action;
  if (!S.hand.includes(card) || !canCastNow(G, S, card)) return false;
  if (card.m.sacCost && !S.bf.some(isCreature)) return false;
  const tier = action.mode?.startsWith?.("tier:") ? card.m.tiers?.[+action.mode.split(":")[1]] : null;
  if (!pay(G, S, tier ? { ...costFor(G, S, card.m), generic: costFor(G, S, card.m).generic + tier.extra } : costFor(G, S, card.m))) return false;
  if (card.m.sacCost) sacrifice(G, S.agent.chooseSacrifice?.(G, S) ?? S.bf.filter(isCreature).sort((a, b) => objValue(a) - objValue(b))[0]); // 601.2h
  if (card.m.needsSac) paySac(G, S, sacFodder(G, S));
  if (card.m.addCost?.sac && card.m.addCost.mana != null) { // the cheaper of the two: a spare token, else the mana, else a creature
    const f = sacFodder(G, S);
    if (f === "junk" || f?.token) paySac(G, S, f); else if (!pay(G, S, card.m.addCost.mana)) paySac(G, S, f);
  }
  S.hand.splice(S.hand.indexOf(card), 1);
  if (!card.m.creature) for (const o of S.bf) if (o.m.prowess) { o.temp += o.m.prowess.p; o.tempT += o.m.prowess.t; } // 702.108 prowess (resolved at once)
  if (!card.m.creature) for (const o of S.bf) if (o.m.castModes) { // The Vision: one unused mode per noncreature spell this turn; choosing is a dilemma
    if (o.castModesTurn !== G.turn) { o.castModesTurn = G.turn; o.castModesUsed = new Set(); }
    const left = o.m.castModes.filter((k) => !o.castModesUsed.has(k));
    if (!left.length) continue;
    const willAttack = G.active === S.name && (G.step === "main1" || G.step === "beginCombat") && !o.sick && !o.tapped;
    const k = (willAttack && left.includes("doubleStrike") && left[0]) ? "doubleStrike" : left.includes("draw") ? "draw" : left[0];
    o.castModesUsed.add(k);
    if (k === "draw") draw(G, S, 1);
    else if (k === "indestructible") o.indTemp = true;
    else o.grant = { ...(o.grant ?? {}), doubleStrike: true };
    event(G, "dilemma", { S });
  }
  const item = { kind: "spell", id: G.newId(), card, controller: S, target: action.target ?? null, mode: action.mode ?? null };
  G.stack.push(item);
  L(G, `  P${S.name} casts ${card.m.name}${action.target?.m ? " → " + action.target.m.name : action.target?.card ? " → " + action.target.card.m.name : ""}`);
  event(G, "cast", { S, kind: card.m.spell ? "spell" : card.m.creature ? "creature" : "noncreature" }); // 601.2i
  if (card.m.modal) event(G, "dilemma", { S });
  return true;
}
export function playLand(G, S, card) {
  const drops = 1 + S.bf.filter((o) => o.m.extraLand).length;
  const fromGrave = !S.hand.includes(card) && S.grave.includes(card) && S.bf.some((o) => o.m.landsFromGrave); // Icetill Explorer
  if (!card.m.land || !(S.hand.includes(card) || fromGrave) || G.active !== S.name || !MAIN.has(G.step) || G.stack.length || S.landPlayed >= drops) return false; // 305.2
  (fromGrave ? S.grave : S.hand).splice((fromGrave ? S.grave : S.hand).indexOf(card), 1);
  const n = S.landsOut;
  const e = card.m.entry;
  const tapped = e === "tapped" || (e === "late" && n < 2) || (e === "early" && n >= 3);
  S.landPlayed++;
  const o = enter(G, S, card, { tapped });
  if (card.m.fetchCrack && !tapped) { // crack it now: a second land enters (two landfall triggers)
    const k = S.lib.findIndex((c) => c.m.mana?.basic);
    if (k >= 0) {
      if (card.m.fetchCrack.life) loseLife(G, S, 1);
      leave(G, o, "dies", { sacrificed: true });
      const b = enter(G, S, S.lib.splice(k, 1)[0], { tapped: true });
      if (card.m.fetchCrack.untap4 && S.landsOut >= 4) b.tapped = false;
      for (let i = S.lib.length - 1; i > 0; i--) { const j = Math.floor(G.r() * (i + 1)); [S.lib[i], S.lib[j]] = [S.lib[j], S.lib[i]]; } // then shuffle
      L(G, `  P${S.name} cracks ${card.m.name}`);
      return true;
    }
  }
  if (card.m.modal && !tapped) event(G, "dilemma", { S });
  return true;
}
export function resolveTop(G) {
  const item = G.stack.pop();
  const S = item.controller;
  if (item.kind === "trigger") {
    resolveEffect(G, S, item.eff, item.src, { ...item.ctx, target: item.target });
    return;
  }
  const m = item.card.m;
  const targeted = m.counter || m.bounce || (m.spellRemoval?.length && item.target !== "opp" && m.spellRemoval[0].kind !== "edict") || m.protect || m.trick;
  if (m.spell && targeted && item.target && !legalTarget(G, S, item.target, m.counter ?? m.spellRemoval?.[0])) { // 608.2b
    L(G, `    ${m.name} doesn't resolve: its target is gone`);
    S.grave.push(item.card);
    return;
  }
  if (!m.spell) { enter(G, S, item.card); return; } // 608.3
  if (item.mode?.startsWith?.("m:") && m.modes) { // a "Choose one" spell: only the chosen mode (700.2)
    const md = m.modes[+item.mode.slice(2)];
    if (md.removal && item.target?.owner && !legalTarget(G, S, item.target, md.removal[0])) { S.grave.push(item.card); return; } // 608.2b
    if (md.sacFirst) { const f = sacFodder(G, S); if (f && (f === "junk" || f.token)) paySac(G, S, f); else { S.grave.push(item.card); return; } }
    if (md.removal && item.target?.owner) { const victim = item.target.owner; if (md.removal.some((r) => applyRemoval(G, S, r, item.target, null)) && m.drainOnHit) { loseLife(G, victim, m.drainOnHit); gainLife(G, S, m.drainOnHit); } }
    if (md.bounce && item.target?.owner && item.target.kind !== "spell") leave(G, item.target, "hand");
    if (md.pump?.length) for (const o of S.bf) if (isCreature(o)) { o.temp += md.pump[0]; o.tempT += md.pump[1]; }
    resolveEffect(G, S, md.eff, null, { target: item.target });
    S.grave.push(item.card);
    return;
  }
  // an instant or sorcery: do what it says (608.2c), then it goes to the graveyard (608.2n)
  const mode = item.mode;
  const modeOk = (k) => !m.modal || mode == null || mode === k; // 700.2: only the chosen mode happens
  if (m.counter && item.target?.kind === "spell" && modeOk("counter")) {
    const t = item.target, owner = t.controller;
    if (m.counter.unless && owner.agent.payToSave?.(G, owner, t, m.counter.unless) !== false && pay(G, owner, m.counter.unless)) L(G, `    P${owner.name} pays ${m.counter.unless}`);
    else { G.stack.splice(G.stack.indexOf(t), 1); (t.kind !== "spell" ? [] : m.counter.exile ? owner.exile : owner.grave).push(t.card); L(G, `    ${t.card.m.name} is countered${m.counter.exile ? " and exiled" : ""}`); } // 701.6a; "exile it instead" is a replacement (614.1a)
  }
  if (m.fog) {
    if (m.fog.all) G.prevent.all = true;
    if (m.fog.side) G.prevent.side.add(S.name);
    if (m.fog.player) G.prevent.player.add(S.name);
    if (m.fog.untilNext) G.preventUntil.set(S.name, true); // until S's next turn (cleared in S's untap step)
  }
  if (m.teamShield) for (const o of S.bf) if (isCreature(o)) { o.hexTemp = true; o.indTemp = true; }
  if (m.splitUp) {
    const want = item.mode === "untapped" ? false : true;
    for (const P of G.P) for (const o of [...P.bf].filter((o) => isCreature(o) && !!o.tapped === want)) destroy(G, o);
  }
  if (m.exileAttackers) {
    const gone = [...S.opp.bf].filter((o) => o.attacking);
    for (const o of gone) leave(G, o, "exile");
    if (m.giftLandPerExiled) giveBasic(G, S.opp, gone.length);
  }
  if (m.bounceAttackers) for (const P of G.P) for (const o of [...P.bf].filter((o) => o.attacking)) leave(G, o, "hand");
  if (m.bounce && item.target?.owner && item.target.kind !== "spell" && modeOk("bounce")) leave(G, item.target, "hand");
  if (m.protect && item.target?.owner) { if (m.protect.hex) item.target.hexTemp = true; if (m.protect.ind) item.target.indTemp = true; }
  if (m.trick && item.target?.owner && (item.mode == null || item.mode === "trick")) { // until end of turn (611.2a), cleared in cleanup (514.2)
    const o = item.target; o.temp += m.trick.p; o.tempT += m.trick.t;
    o.grant = { ...(o.grant ?? {}), ...(m.trick.firstStrike && { firstStrike: true }), ...(m.trick.trample && { trample: true }), ...(m.trick.lifelink && { lifelink: true }), ...(m.trick.deathtouch && { deathtouch: true }) };
    if (m.trick.indestructible) o.indTemp = true;
    if (m.trick.untap) o.tapped = false; // "Untap it." — an attacker can still block next turn, a tapped creature can block now
  }
  if (m.confront != null) for (const P of G.P) {
    let p = 0; for (const o of P.bf.filter(isCreature).sort((a, b) => objValue(b) - objValue(a))) if (p + power(o) <= m.confront) p += power(o); else sacrifice(G, o);
  }
  if (m.sweep?.mvMax != null) sweepSmall(G, m.sweep.mvMax);
  else if (m.sweep) for (const P of m.sweep.oneSided ? [S.opp] : G.P) for (const o of [...P.bf].filter(isCreature)) {
    if (m.sweep.kill) (m.sweep.kill === "exile" ? leave(G, o, "exile") : destroy(G, o));
    else if (m.sweep.dmg) damageCreature(G, o, item.mode?.startsWith?.("tier:") ? m.tiers[+item.mode.split(":")[1]].dmg : m.sweep.dmg, null);
    else if (m.sweep.shrink) o.shrink += m.sweep.shrink;
  }
  if (m.spellRemoval?.length && mode !== "effect" && mode !== "trick" && mode !== "bounce" && mode !== "counter") {
    const list = mode?.startsWith("removal:") ? [m.spellRemoval[+mode.split(":")[1]]] : m.spellRemoval;
    const victim = item.target?.owner;
    let hit = false;
    for (const rem of list) if (applyRemoval(G, S, rem, item.target, null)) { hit = true; break; }
    if (hit && victim && victim !== S && m.drainOnHit) { loseLife(G, victim, m.drainOnHit); gainLife(G, S, m.drainOnHit); }
    if (hit && victim && victim !== S) { if (m.giftLand) giveBasic(G, victim, m.giftLand); if (m.giftMaps) victim.junk += m.giftMaps; }
  }
  if (m.etb && (mode == null || mode === "effect" || !m.modal)) resolveEffect(G, S, m.etb, null, { target: item.target });
  S.grave.push(item.card);
}

/* ---------------- other actions ---------------- */
/** Keywords an Equipment gives ("Equipped creature … has double strike and trample"), recomputed when attachments change. */
function refreshEqGrant(o) {
  const g = {};
  for (const e of o.owner.bf) if (e.attachedTo === o) Object.assign(g, e.m.equip?.grant ?? {});
  o.eqGrant = Object.keys(g).length ? g : null;
}
/** Equip cost after discounts: Dwarven Mauler, Dragonfire Blade's colors, Kíli's free first equip each turn. */
export function equipCost(G, S, eq, tgt) {
  let c = eq.m.equip?.cost ?? 1;
  if (tgt?.m.equipDiscount) c -= tgt.m.equipDiscount;
  if (eq.m.equip?.perColor && tgt) c -= String(tgt.m.colors ?? "").length || 1;
  const story = S.bf.filter((o) => o.m.legend || o.m.equip || o.m.artifact).length >= 3;
  if (story && S.bf.some((o) => o.m.freeEquip) && S.freeEquipTurn !== G.turn) c = 0;
  return Math.max(0, c);
}
function equip(G, S, eq, tgt) {
  if (!eq.m.equip || !S.bf.includes(eq) || !S.bf.includes(tgt) || !isCreature(tgt)) return false;
  if (G.active !== S.name || !MAIN.has(G.step) || G.stack.length || abilitiesLocked(G)) return false; // 702.6a: sorcery speed
  const c = equipCost(G, S, eq, tgt);
  if (c === 0 && (eq.m.equip.cost ?? 1) > 0 && S.bf.some((o) => o.m.freeEquip)) S.freeEquipTurn = G.turn;
  if (!pay(G, S, c)) return false;
  if (eq.attachedTo) { const h = eq.attachedTo; h.eqP -= eq.m.equip.p ?? 0; h.eqT -= eq.m.equip.t ?? 0; eq.attachedTo = null; refreshEqGrant(h); }
  eq.attachedTo = tgt; tgt.eqP += eq.m.equip.p ?? 0; tgt.eqT += eq.m.equip.t ?? 0;
  refreshEqGrant(tgt);
  L(G, `  P${S.name} equips ${eq.m.name} to ${tgt.m.name}`);
  return true;
}
/** 606: activate a loyalty ability — sorcery speed, once per turn per planeswalker, pay loyalty first. */
function loyalty(G, S, o, i, target) {
  const ab = o.m.pw?.abil?.[i];
  if (!ab || abilitiesLocked(G) || !S.bf.includes(o) || o.pwTurn === G.turn || G.active !== S.name || !MAIN.has(G.step) || G.stack.length) return false; // 606.3
  if (o.loyalty + ab.cost < 0) return false;
  o.loyalty += ab.cost; o.pwTurn = G.turn; // 606.4: the cost is paid on activation
  G.stack.push({ kind: "trigger", controller: S, src: o, eff: ab.eff, ctx: { ev: "loyalty" }, target: target ?? null, id: G.newId() });
  L(G, `  P${S.name} activates ${o.m.name} ${ab.cost >= 0 ? "+" : ""}${ab.cost} (loyalty ${o.loyalty})`);
  return true;
}
/** Can this creature land be animated now, paying with its other mana sources? */
export function canAnimate(G, S, o) {
  if (!o.m.manland || !S.bf.includes(o) || o.animated || o.tapped) return false;
  o.tapped = true; const ok = canPay(S, G, o.m.manland.cost); o.tapped = false;
  return ok;
}
function animate(G, S, o) {
  if (!canAnimate(G, S, o)) return false;
  o.tapped = true; const ok = pay(G, S, o.m.manland.cost); o.tapped = false; // it can't pay for itself and still attack
  if (!ok) return false;
  o.animated = { p: o.m.manland.p, t: o.m.manland.t };
  o.grant = { ...(o.grant ?? {}), ...o.m.manland.grant };
  L(G, `  P${S.name} animates ${o.m.name} (${o.m.manland.p}/${o.m.manland.t})`);
  return true;
}
function crew(G, S, v, crewers) {
  if (!v.m.crew || !S.bf.includes(v) || v.crewed || abilitiesLocked(G)) return false;
  const tot = crewers.reduce((s, o) => s + power(o), 0);
  if (tot < v.m.crew || crewers.some((o) => !S.bf.includes(o) || o.tapped || !isCreature(o) || o === v)) return false;
  for (const o of crewers) o.tapped = true; // 702.122a
  v.crewed = true;
  return true;
}
/** Perform an agent's action; false if it isn't legal now (treated as a pass). */
function act(G, S, a) {
  if (!a) return false;
  G.actions++;
  if (a.type === "land") return playLand(G, S, a.card);
  if (a.type === "cast") return cast(G, S, a);
  if (a.type === "equip") return equip(G, S, a.eq, a.target);
  if (a.type === "crew") return crew(G, S, a.vehicle, a.crewers);
  if (a.type === "loyalty") return loyalty(G, S, a.o, a.i, a.target);
  if (a.type === "animate") return animate(G, S, a.o);
  if (a.type === "crack") { if (S.junk <= 0 || abilitiesLocked(G) || !canPay(S, G, 2) || !pay(G, S, 2)) return false; sacJunk(G, S); draw(G, S, 1); L(G, `  P${S.name} cracks a Clue`); return true; } // "{2}, Sacrifice: draw a card"
  if (a.type === "outletSac") { if (!S.bf.some((o) => o.m.sacOutlet) || abilitiesLocked(G)) return false; const ok = paySac(G, S, a.what); if (ok) L(G, `  P${S.name} sacrifices ${a.what === "junk" ? "a token" : a.what.m.name}`); return ok; }
  return false;
}

/* ---------------- priority (117) ---------------- */
export function priority(G) {
  let p = G.active, passes = 0;
  for (let guard = 0; guard < 400; guard++) {
    sba(G); if (G.ended) return;
    flushTriggers(G);
    const S = G.P[p];
    const sorcery = G.active === p && MAIN.has(G.step) && !G.stack.length;
    const a = sorcery ? S.agent.main(G, S) : S.agent.respond(G, S);
    if (act(G, S, a)) { passes = 0; continue; } // 117.3c
    passes++;
    if (passes >= 2) { // 117.4
      if (!G.stack.length) return;
      resolveTop(G);
      passes = 0; p = G.active; // 117.3b
      continue;
    }
    p = 1 - p; // 117.3d
  }
}

/* ---------------- combat (506–511) ---------------- */
export function canBlock(b, a) {
  return !b.tapped && isCreature(b) && !has(b, "cantBlock") && !has(a, "unblockable") && (!has(a, "flying") || has(b, "flying") || has(b, "reach"));
}
function declareAttackers(G) {
  const S = G.P[G.active];
  const chosen = (S.cantAttack ? [] : S.agent.attack(G, S) ?? []).filter((o) => S.bf.includes(o) && isCreature(o) && !o.tapped && (!o.sick || has(o, "haste")) && !(has(o, "defender") && !S.bf.some((x) => x.m.defendersAttack))); // 508.1a
  for (const o of chosen) { o.attacking = true; o.attackPw = null; if (!has(o, "vigilance")) o.tapped = true; } // 508.1f
  const pwT = chosen.length && S.opp.bf.some((o) => o.m.pw) ? S.agent.attackTargets?.(G, S, chosen) : null; // 508.1b: player or planeswalker
  if (pwT) for (const [a, w] of pwT) if (chosen.includes(a) && w?.m?.pw && S.opp.bf.includes(w)) a.attackPw = w;
  G.attackers = chosen;
  if (chosen.length) {
    L(G, `  P${S.name} attacks with ${chosen.map((o) => `${o.m.name} ${power(o)}/${toughness(o)}`).join(", ")}`);
    event(G, "attack", { S });
    for (const o of chosen) { event(G, "selfattack", { S, o }); if (o.m.modalAttack) event(G, "dilemma", { S }); }
  }
}
function declareBlockers(G) {
  const T = G.P[1 - G.active];
  const atk = G.attackers.filter((o) => o.attacking);
  const raw = T.agent.block(G, T, atk) ?? new Map();
  const blocks = new Map(), used = new Set();
  for (const [a, bl] of raw) {
    const ok = bl.filter((b) => T.bf.includes(b) && !used.has(b) && canBlock(b, a));
    if (has(a, "menace") && ok.length < 2) continue; // 702.111b
    if (ok.length) { blocks.set(a, ok); ok.forEach((b) => used.add(b)); a.blocked = true; } // 509.1h: stays blocked
  }
  G.blocks = blocks;
  if (blocks.size) L(G, `    blocks: ${[...blocks].map(([a, b]) => `${b.map((x) => x.m.name).join("+")} on ${a.m.name}`).join("; ")}`);
}
const strikesIn = (o, step) => (has(o, "doubleStrike") ? true : step === "first" ? has(o, "firstStrike") : !has(o, "firstStrike"));
function combatDamage(G, step) {
  const S = G.P[G.active], T = S.opp;
  const prevented = (victimSide, toPlayer) => G.prevent.all || G.prevent.side.has(victimSide) || (toPlayer && (G.prevent.player.has(victimSide) || G.preventUntil.has(victimSide))); // 615
  const dmg = []; // [target, n, src]
  for (const a of G.attackers.filter((o) => o.attacking && S.bf.includes(o))) {
    if (!strikesIn(a, step)) continue;
    const bl = (G.blocks.get(a) ?? []).filter((b) => T.bf.includes(b));
    let left = power(a);
    const face = a.attackPw && T.bf.includes(a.attackPw) ? a.attackPw : "player";
    if (!a.blocked) { dmg.push([face, left, a]); continue; } // 510.1a
    for (const b of bl) { // 510.1c: assign lethal in turn, rest to the last (or the player with trample)
      if (left <= 0) break;
      const need = has(a, "deathtouch") ? 1 : Math.max(0, toughness(b) - b.damage); // 702.2c
      const n = Math.min(left, need || 0);
      dmg.push([b, n, a]); left -= n;
    }
    if (left > 0) { if (has(a, "trample") || !bl.length) { if (has(a, "trample")) dmg.push([face, left, a]); } else dmg.push([bl[bl.length - 1], left, a]); } // 702.19b
  }
  for (const [a, bl] of G.blocks) for (const b of bl) if (T.bf.includes(b) && S.bf.includes(a) && a.attacking && strikesIn(b, step)) dmg.push([a, power(b), b]);
  for (const [tgt, n, src] of dmg) { // 510.2: all at once
    if (n <= 0) continue;
    const victimSide = tgt === "player" ? T.name : tgt.owner.name;
    if (prevented(victimSide, tgt === "player")) continue;
    if (tgt === "player") { loseLife(G, T, n); event(G, "selfconnect", { S, o: src }); event(G, "connect", { S, o: src }); }
    else if (tgt.m?.pw && !isCreature(tgt)) tgt.loyalty -= n; // 120.3c: damage to a planeswalker removes loyalty
    else damageCreature(G, tgt, n, src);
    if (has(src, "lifelink")) gainLife(G, src.owner, n); // 702.15b
  }
}

/* ---------------- the turn ---------------- */
export function runStep(G, step) {
  G.step = step;
  const S = G.P[G.active];
  switch (step) {
    case "untap": // 502: no priority
      for (const o of S.bf) { o.tapped = false; o.sick = false; }
      G.preventUntil.delete(S.name); S.cantAttack = false;
      S.landPlayed = 0; S.drawsThisTurn = 0; S.opp.drawsThisTurn = 0; S.sacThisTurn = 0; S.opp.sacThisTurn = 0;
      return;
    case "upkeep": {
      event(G, "upkeep", { S });
      for (const o of S.bf) if (o.m.peace && (o.peace ?? 0) >= o.m.peace.win) { G.ended = true; G.winner = S.name; G.reason = "peace"; L(G, `  P${S.name} wins with ${o.m.name}`); return; } // 104.2b
      break;
    }
    case "draw": {
      if (!(G.turn === 1)) draw(G, S, 1); // 103.8a
      for (const o of S.opp.bf) if (o.m.pw?.oppDrawDraw) draw(G, S.opp, 1); // The Theorist
      break;
    }
    case "beginCombat": {
      G.attackers = []; G.blocks = new Map();
      for (const P of G.P) for (const o of P.bf) if (o.m.peace) { // each Peace in Our Time asks the active player
        const yes = S.agent.acceptPeace ? S.agent.acceptPeace(G, S, o) : true;
        if (yes) { draw(G, S, 1); S.cantAttack = true; o.peace = (o.peace ?? 0) + 1; L(G, `    P${S.name} takes the peace draw (${o.peace})`); }
      }
      break;
    }
    case "declareAttackers": declareAttackers(G); G.skipCombat = !G.attackers.length; break; // 508.8
    case "declareBlockers": declareBlockers(G); break;
    case "firstStrikeDamage":
      if (![...G.attackers, ...[...G.blocks.values()].flat()].some((o) => has(o, "firstStrike") || has(o, "doubleStrike"))) return; // 510.4
      combatDamage(G, "first"); break;
    case "combatDamage": combatDamage(G, "regular"); break;
    case "endCombat": break;
    case "end": event(G, "end", { S }); break;
    case "cleanup": { // 514
      const extra = S.hand.length - 7;
      for (let i = 0; i < extra; i++) {
        const j = S.agent.chooseDiscard?.(G, S) ?? S.hand.reduce((b, c, k) => (b < 0 || (c.m.value ?? 0) < (S.hand[b].m.value ?? 0) ? k : b), -1);
        S.grave.push(S.hand.splice(j, 1)[0]);
      }
      for (const P of G.P) for (const o of P.bf) { o.damage = 0; o.dtDamage = false; o.temp = 0; o.tempT = 0; o.shrink = 0; o.hexTemp = false; o.indTemp = false; o.grant = null; o.crewed = false; o.animated = null; o.attacking = false; o.attackPw = null; o.blocked = false; }
      G.prevent = { all: false, side: new Set(), player: new Set() };
      sba(G);
      if (G.pending.length) { flushTriggers(G); priority(G); } // 514.3a
      return;
    }
  }
  priority(G);
  if (step === "endCombat") for (const o of S.bf) { o.attacking = false; o.blocked = false; }
}
export function playTurn(G) {
  G.turn++;
  const S = G.P[G.active];
  L(G, `T${Math.ceil(G.turn / 2)} P${S.name} (life ${S.life} vs ${S.opp.life}; hand ${S.hand.length}; board ${S.bf.filter(isCreature).map((o) => o.m.name).join(", ") || "-"} | ${S.opp.bf.filter(isCreature).map((o) => o.m.name).join(", ") || "-"})`);
  G.skipCombat = false;
  for (const step of STEPS) {
    if (G.ended) return;
    if (G.skipCombat && ["declareBlockers", "firstStrikeDamage", "combatDamage"].includes(step)) continue;
    runStep(G, step);
  }
  G.active = 1 - G.active;
}
/** Play a whole game. Returns { winner: 0 | 1 | null, turns, reason }. */
export function runGame(G) {
  while (!G.ended && G.turn < G.maxTurn * 2) playTurn(G);
  if (!G.ended) { G.ended = true; G.winner = G.P[0].life === G.P[1].life ? null : G.P[0].life > G.P[1].life ? 0 : 1; G.reason = "turns"; }
  return { winner: G.winner, turns: Math.ceil(G.turn / 2), reason: G.reason };
}
