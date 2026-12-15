/**
 * Baseline agent: the simplest player that uses every option the rules engine offers.
 * It's the starting point for the decision layer, not the decision layer itself.
 *
 *   main     — land, then the best sorcery-speed play by value; holds mana for a counterspell it can cast
 *   respond  — counters an opponent's spell worth countering; protects a creature targeted by removal;
 *              fogs / Settle / Aetherize when the incoming attack would be lethal or large; at the
 *              opponent's end step, spends leftover mana on instants and flash creatures
 *   attack / block — the old sim's minimax combat search (lib/duel.mjs chooseAttack / bestBlocks)
 */
import { chooseAttack, bestBlocks } from "../duel.mjs";
import { isCreature, power, toughness, objValue, manaAvailable, canCastNow, legalTarget, canCounter, hexproof, costObj, canAnimate, equipCost, costFor } from "./engine.mjs";
import { sourceColors } from "./mana.mjs";

const cost = (c) => c.m.cost ?? 0;
const instantInteraction = (c) => c.m.counter || c.m.fog || c.m.exileAttackers || c.m.bounceAttackers || c.m.protect || (c.m.trick && !c.m.spellRemoval?.length);

/** Best legal target for a removal mode among the opponent's creatures. */
export function bestRemovalTarget(G, S, rem) {
  if (rem.kind === "edict") return null;
  const opts = S.opp.bf.filter((o) => isCreature(o) && legalTarget(G, S, o, rem) && (rem.kind !== "dmg" || rem.n >= toughness(o) - o.damage) && (rem.kind !== "shrink" || rem.n >= toughness(o)));
  if (rem.kind === "kill" && rem.pw) opts.push(...S.opp.bf.filter((o) => o.m.pw && !isCreature(o) && legalTarget(G, S, o, rem)));
  return opts.sort((a, b) => targetValue(b) - targetValue(a))[0] ?? null;
}
/** A planeswalker left alone keeps paying off: worth its loyalty plus a turn of value. */
const targetValue = (o) => (o.m.pw && !isCreature(o) ? (o.loyalty ?? 0) + 2 : objValue(o));
/** The loyalty ability to use now (606), or null. Keeps the walker alive unless the minus is worth it. */
export function bestLoyalty(G, S, o) {
  if (!o.m.pw || o.pwTurn === G.turn) return null;
  let best = null;
  o.m.pw.abil.forEach((ab, i) => {
    if (o.loyalty + ab.cost < 0) return;
    const e = ab.eff;
    let v = 0, target = null;
    if (e.removal?.length) { target = bestRemovalTarget(G, S, e.removal[0]); if (target) v += targetValue(target) + 0.5; else if (!e.any) return; }
    if (e.bounce) { target = S.opp.bf.filter((x) => isCreature(x) && !hexproof(x)).sort((a, b) => objValue(b) - objValue(a))[0]; if (target) v += objValue(target) * 0.6; else if (!e.any) return; }
    v += (e.draw ?? 0) * 1.2 + (e.tokens ?? []).reduce((t, p) => t + p + 0.5, 0) + (e.dmg ?? 0) * 0.6 + (e.gain ?? 0) * 0.2 + (e.treasure ?? 0) * 0.5 + (e.counterTarget ?? 0) * 0.7 + (e.oppDiscard ?? 0) + (e.ramp ?? 0);
    if (!ab.read && ab.cost <= 0) return; // an ability we can't read: only its loyalty gain is known
    const left = o.loyalty + ab.cost;
    if (left <= 0 && v < 4) return; // don't throw the walker away for a small effect
    v += ab.cost * 0.3; // loyalty is life for the walker
    if (!best || v > best.v) best = { v, i, target };
  });
  return best && best.v > 0 ? best : null;
}
/** What casting card now is worth (0 = don't). Same scale as the old sim: a creature is worth its value + 1. */
export function playValue(G, S, c) {
  const m = c.m;
  if (m.counter || (m.fog && !m.fog.untilNext) || m.exileAttackers || m.bounceAttackers || m.protect || (m.trick && !m.spellRemoval?.length)) return { v: 0 };
  if (m.legend && S.bf.some((o) => o.m.name === m.name)) return { v: 0 }; // the legend rule would bin one
  if (m.peace) return { v: S.opp.bf.filter(isCreature).length <= S.bf.filter(isCreature).length + 2 ? 6 : 3 }; // a win condition
  if (m.splitUp) {
    const val = (P, tapped) => P.bf.filter((o) => isCreature(o) && !!o.tapped === tapped).reduce((t, o) => t + objValue(o), 0);
    const opts = [true, false].map((tp) => ({ tp, v: val(S.opp, tp) - val(S, tp) })).sort((a, b) => b.v - a.v)[0];
    return opts.v > 1.5 ? { v: opts.v, mode: opts.tp ? "tapped" : "untapped" } : { v: 0 };
  }
  if (m.fog?.untilNext) { // Morningtide's Light: a proactive fog when their board threatens a lot
    const theirs = S.opp.bf.filter(isCreature).reduce((t, o) => t + power(o), 0);
    return { v: theirs >= Math.min(8, S.life) ? theirs / 2 : 0 };
  }
  if (m.modes && m.spell) return bestMode(G, S, c);
  if (m.pw) return { v: cost(c) + 1.5 };
  if (m.sunder) { const sw = (P) => P.bf.filter((o) => isCreature(o) && !(o.m.types ?? []).includes("Elemental")).reduce((t, o) => t + objValue(o), 0); return { v: (m.value ?? 1) + 1 + sw(S.opp) - sw(S) }; } // a planeswalker: repeatable value
  if (m.creature || m.crew) return { v: (m.value ?? 1) + 1 };
  if (m.sweep?.mvMax != null) {
    const hits = (P) => P.bf.filter((o) => (isCreature(o) || o.m.equip) && !o.m.land && (o.token ? 0 : o.m.cost ?? 0) <= m.sweep.mvMax).reduce((t, o) => t + objValue(o), 0) + (P.junk + P.treasures) * 0.4;
    const v = hits(S.opp) - hits(S);
    return { v: v > 1.5 ? v : 0 };
  }
  if (m.tiers) { // pick the tier that kills the most of theirs for the mana we have
    const avail = manaAvailable(S, G) - (cost(c) || 0);
    let best = { v: 0 };
    m.tiers.forEach((tr, i) => {
      if (tr.extra > avail) return;
      const hits = (P) => P.bf.filter((o) => isCreature(o) && toughness(o) - o.damage <= tr.dmg).reduce((t, o) => t + objValue(o), 0);
      const v = hits(S.opp) - hits(S);
      if (v > 1.5 && v > best.v) best = { v, mode: `tier:${i}` };
    });
    return best;
  }
  if (m.sweep) {
    const hits = (P) => P.bf.filter(isCreature).filter((o) => (m.sweep.kill ? true : m.sweep.dmg ? toughness(o) - o.damage <= m.sweep.dmg : toughness(o) <= m.sweep.shrink)).reduce((t, o) => t + objValue(o), 0);
    const v = hits(S.opp) - (m.sweep.oneSided ? 0 : hits(S));
    return { v: v > 1.5 ? v : 0 };
  }
  if (m.spellRemoval?.length) {
    for (let i = 0; i < m.spellRemoval.length; i++) {
      const rem = m.spellRemoval[i];
      if (rem.kind === "edict") return { v: S.opp.bf.some(isCreature) ? 3 : 0, mode: m.modal ? `removal:${i}` : null };
      if ((rem.kind === "bite" || rem.kind === "fight") && !S.bf.some(isCreature)) continue;
      const t = bestRemovalTarget(G, S, rem);
      if (t) return { v: objValue(t) + 0.5, target: t, mode: m.modal ? `removal:${i}` : null };
      if (rem.anyTarget && S.opp.life <= rem.n) return { v: 99, target: "opp" };
    }
    if (m.etb?.any) return { v: cost(c) + 0.2, mode: m.modal ? "effect" : null };
    return { v: 0 };
  }
  if (m.bounce) {
    const t = S.opp.bf.filter((o) => isCreature(o) && !hexproof(o)).sort((a, b) => objValue(b) - objValue(a))[0];
    if (t) return { v: objValue(t) * 0.6, target: t, mode: m.modal ? "bounce" : null };
    if (m.modal && m.etb?.any) return { v: cost(c) + 0.2, mode: "effect" };
    return { v: 0 };
  }
  if (m.etb?.any || m.triggers?.length || m.dork || m.extraLand || m.equip || m.dilemmaDrain || m.dilemmaDraw) return { v: cost(c) + 0.5 };
  if (m.dead && !m.spell) return { v: 0.5 };
  return { v: m.spell ? 0 : 0.5 };
}

/** The best single mode of a "Choose one" spell (counter modes are left to respond). */
export function bestMode(G, S, c) {
  let best = { v: 0 };
  c.m.modes.forEach((md, i) => {
    if (md.counter) return;
    let v = 0, target = null;
    if (md.removal) {
      for (const rem of md.removal) { const t = bestRemovalTarget(G, S, rem); if (t) { target = t; v = targetValue(t) + 0.5; break; } if (rem.anyTarget && S.opp.life <= rem.n) { target = "opp"; v = 99; break; } }
      if (!target) return;
    }
    if (md.bounce) { const t = S.opp.bf.filter((o) => isCreature(o) && !hexproof(o)).sort((a, b) => objValue(b) - objValue(a))[0]; if (!t) return; target = t; v += objValue(t) * 0.6; }
    if (md.sacFirst && !(S.junk > 0 || S.bf.some((o) => o.token && isCreature(o)))) return;
    const e = md.eff;
    v += (e.draw ?? 0) * 1.2 + (e.gain ?? 0) * (S.life <= 8 ? 0.5 : 0.15) + (e.dmg ?? 0) * 0.6 + (e.tokens ?? []).reduce((t, p) => t + p + 0.5, 0) + (e.treasure ?? 0) * 0.5 + (e.oppDiscard ?? 0);
    if (md.pump?.length) v += 0; // a combat trick mode: left to combat
    if (v > best.v) best = { v, target, mode: `m:${i}` };
  });
  return best;
}
/** Attach an unattached Equipment to the creature where it's cheapest and does the most. */
export function bestEquip(G, S) {
  const avail = manaAvailable(S, G);
  let best = null;
  for (const eq of S.bf.filter((o) => o.m.equip && !o.attachedTo)) for (const h of S.bf.filter((o) => isCreature(o) && !o.m.equip)) {
    const c = equipCost(G, S, eq, h);
    if (c > avail) continue;
    const g = eq.m.equip.grant ?? {};
    const v = objValue(h) * 0.3 + (eq.m.equip.p ?? 0) + (eq.m.equip.t ?? 0) * 0.5 + (g.doubleStrike ? power(h) + 1 : 0) + (g.haste && h.sick ? 1 : 0) + (g.deathtouch ? 1 : 0) + (g.lifelink ? 0.5 : 0) + (g.trample ? 0.3 : 0) - c * 0.2 - (h.sick && !g.haste ? 0.5 : 0);
    if (!best || v > best.v) best = { v, eq, h };
  }
  return best ? { type: "equip", eq: best.eq, target: best.h } : null;
}
/** Artifact tokens: feed a free sacrifice outlet when something pays off, else crack Clues with spare mana. */
export function tokenUse(G, S, myTurn) {
  if (S.junk <= 0) return null;
  const payoff = S.bf.some((o) => (o.m.triggers ?? []).some((t) => t.ev === "sac")) || S.bf.some((o) => o.m.pursuit);
  if (myTurn && payoff && S.bf.some((o) => o.m.sacOutlet) && (G.step === "main2" || S.bf.some((o) => o.m.pursuit) === false)) return { type: "outletSac", what: "junk" };
  if (manaAvailable(S, G) >= 2 && (!myTurn || G.step === "main2")) return { type: "crack" };
  return null;
}
export const baselineAgent = {
  mulligan(G, S) { // 103.5 London mulligan, once: 0–1 or 6–7 lands → shuffle, draw 7, bottom the worst
    const lands = S.hand.filter((c) => c.m.land).length;
    if (lands >= 2 && lands <= 5) return;
    S.lib.push(...S.hand); S.hand = [];
    for (let i = S.lib.length - 1; i > 0; i--) { const j = Math.floor(G.r() * (i + 1)); [S.lib[i], S.lib[j]] = [S.lib[j], S.lib[i]]; }
    S.hand = S.lib.splice(0, 7);
    const ls = S.hand.filter((c) => c.m.land);
    const worst = ls.length > 3 ? ls[0] : [...S.hand].sort((a, b) => cost(b) - cost(a))[0];
    S.hand.splice(S.hand.indexOf(worst), 1); S.lib.push(worst);
  },

  main(G, S) {
    const graveLand = S.bf.some((o) => o.m.landsFromGrave) ? S.grave.find((c) => c.m.land) : null;
    const land = S.hand.find((c) => c.m.land) ?? graveLand;
    if (land && S.landPlayed < 1 + S.bf.filter((o) => o.m.extraLand).length) {
      if (!S.hand.some((c) => c.m.land)) return { type: "land", card: graveLand }; // Icetill Explorer: from the graveyard
      // the land that adds a color the hand still needs, untapped when there's something to cast now
      const have = new Set(S.bf.filter((o) => o.m.land).flatMap((o) => [...sourceColors(o, S, G)]));
      const need = new Set(S.hand.filter((c) => !c.m.land).flatMap((c) => costObj(c.m).pips.flatMap((p) => [...p])));
      const score = (c) => {
        const cols = c.m.mana ? c.m.mana.base + c.m.mana.cond.map((k) => k.colors).join("") : "";
        const adds = [...new Set(cols)].filter((x) => need.has(x) && !have.has(x)).length;
        const tapped = c.m.entry === "tapped" || (c.m.entry === "late" && S.landsOut < 2) || (c.m.entry === "early" && S.landsOut >= 3);
        return adds * 3 + (tapped ? -1 : 0) + (c.m.modal && !tapped ? 0.5 : 0);
      };
      const lands = S.hand.filter((c) => c.m.land).sort((a, b) => score(b) - score(a));
      return { type: "land", card: lands[0] };
    }
    for (const o of S.bf) { // planeswalkers before spells: a removal minus clears the way, a plus is free
      const b = bestLoyalty(G, S, o);
      if (b) return { type: "loyalty", o, i: b.i, target: b.target };
    }
    const reserve = Math.min(...S.hand.filter((c) => c.m.counter).map(cost), Infinity);
    const avail = manaAvailable(S, G);
    let best = null;
    for (const c of S.hand) {
      if (c.m.land || !canCastNow(G, S, c)) continue;
      if (Number.isFinite(reserve) && !c.m.counter && cost(c) > avail - reserve && G.step === "main2") continue; // keep counter mana up going into their turn
      const p = playValue(G, S, c);
      if (p.v > 0 && (!best || p.v > best.v)) best = { ...p, card: c };
    }
    if (best) return { type: "cast", card: best.card, target: best.target, mode: best.mode };
    const t = tokenUse(G, S, true);
    if (t) return t;
    return bestEquip(G, S);
  },

  respond(G, S) {
    const top = G.stack[G.stack.length - 1];
    // fast path: nothing at instant speed in hand and nothing to crew → pass
    const avail = manaAvailable(S, G);
    if (!S.hand.some((c) => (c.m.instant || c.m.flash) && (({ generic, pips }) => generic + pips.length)(costFor(G, S, c.m)) <= avail) && !(G.step === "beginCombat" && G.active === S.name && S.bf.some((o) => o.m.crew || o.m.manland)) && !(S.junk > 0 && avail >= 2 && G.step === "end" && G.active !== S.name)) return null;
    const castable = (f) => S.hand.filter((c) => !c.m.land && f(c) && canCastNow(G, S, c));
    // 1. counter an opponent's spell worth countering
    if (top && top.kind === "spell" && top.controller !== S) {
      const m = top.card.m;
      const hurtsMe = (top.target?.owner === S) || (m.sweep && S.bf.some(isCreature)) || m.spellRemoval?.some((r) => r.kind === "edict");
      const worth = hurtsMe || (m.creature && (m.value ?? 1) >= 3) || (m.cost ?? 0) >= 4;
      if (worth) {
        const ctr = castable((c) => canCounter(c.m, top)).sort((a, b) => cost(a) - cost(b))[0];
        if (ctr) return { type: "cast", card: ctr, target: top, mode: ctr.m.modal ? "counter" : null };
      }
    }
    // 2. protect a creature an opponent's spell or ability is aiming at
    if (top && top.controller !== S && top.target?.owner === S && S.bf.includes(top.target)) {
      const pr = castable((c) => c.m.protect)[0];
      if (pr) return { type: "cast", card: pr, target: top.target };
    }
    // 3. on defence after blocks: fog or sweep the attack when it would be lethal or large
    if (!G.stack.length && G.step === "declareBlockers" && G.active !== S.name) {
      const unblocked = G.attackers.filter((a) => a.attacking && !a.blocked);
      const incoming = unblocked.reduce((t, a) => t + power(a) * (a.m.doubleStrike ? 2 : 1), 0);
      if (incoming >= S.life || incoming >= 6 || G.attackers.length >= 3) {
        const exile = castable((c) => c.m.exileAttackers || c.m.bounceAttackers)[0];
        if (exile && G.attackers.length >= 2) return { type: "cast", card: exile };
        const fog = castable((c) => c.m.fog && !c.m.fog.untilNext && (!c.m.sacCost || S.bf.some(isCreature)))[0];
        if (fog && G.prevent && !G.prevent.all) return { type: "cast", card: fog };
      }
    }
    // 3b. opponent's end step: crack tokens with mana nobody used
    if (!G.stack.length && G.step === "end" && G.active !== S.name) { const t = tokenUse(G, S, false); if (t && t.type === "crack" && !S.hand.some((c) => (c.m.instant || c.m.flash) && canCastNow(G, S, c))) return t; }
    // 4. opponent's end step: spend leftover mana on instants and flash
    if (!G.stack.length && G.step === "end" && G.active !== S.name) {
      let best = null;
      for (const c of castable((c) => (c.m.instant || c.m.flash) && !instantInteraction(c))) {
        const p = playValue(G, S, c);
        if (p.v > 0 && (!best || p.v > best.v)) best = { ...p, card: c };
      }
      if (best) return { type: "cast", card: best.card, target: best.target, mode: best.mode };
    }
    // 5a. beginning of our combat: animate a creature land when nothing they have can block and kill it
    if (!G.stack.length && G.step === "beginCombat" && G.active === S.name && !S.cantAttack) {
      for (const o of S.bf.filter((x) => x.m.manland && !x.sick && canAnimate(G, S, x))) {
        const ml = o.m.manland;
        const blockers = S.opp.bf.filter((b) => isCreature(b) && !b.tapped && (!ml.grant.flying || b.m.flying || b.m.reach || b.grant?.flying));
        const dies = blockers.some((b) => b.m.deathtouch || power(b) >= ml.t);
        if (!dies) return { type: "animate", o };
      }
    }
    // 5. beginning of our combat: crew a vehicle with creatures that can't attack anyway
    if (!G.stack.length && G.step === "beginCombat" && G.active === S.name) {
      for (const v of S.bf.filter((o) => o.m.crew && !o.crewed && !o.sick)) {
        const pool = S.bf.filter((o) => isCreature(o) && o !== v && !o.tapped).sort((a, b) => (b.sick - a.sick) || power(a) - power(b));
        const crew = []; let tot = 0;
        for (const o of pool) { if (tot >= v.m.crew) break; crew.push(o); tot += power(o); }
        if (tot >= v.m.crew && crew.reduce((t, o) => t + (o.sick ? 0 : power(o)), 0) < power(v)) return { type: "crew", vehicle: v, crewers: crew };
      }
    }
    return null;
  },

  /** Peace in Our Time: take the card unless attacking is worth more — and always attack once its counters near the win. */
  acceptPeace(G, S, o) {
    if (o.owner === S) return !S.bf.some((x) => isCreature(x) && power(x) >= 3); // our own: we rarely want to attack
    if ((o.peace ?? 0) >= o.m.peace.win - 4) return false;
    const r = chooseAttack(S, S.opp);
    return !(r.attackers?.length && r.score >= 2.5);
  },
  attack(G, S) { const r = chooseAttack(S, S.opp); G._plan = r; return r.attackers ?? []; },
  /** 508.1b: send just enough attackers at a planeswalker to kill it, unless the player is dead anyway. */
  attackTargets(G, S, attackers) {
    const total = attackers.reduce((t, a) => t + power(a), 0);
    const out = new Map();
    if (total >= S.opp.life) return out;
    const free = [...attackers].sort((a, b) => power(a) - power(b));
    for (const w of S.opp.bf.filter((o) => o.m.pw && !isCreature(o)).sort((a, b) => b.loyalty - a.loyalty)) {
      const team = []; let sum = 0;
      for (const a of free) { if (sum >= w.loyalty) break; if (out.has(a)) continue; team.push(a); sum += power(a); }
      if (sum >= w.loyalty) for (const a of team) out.set(a, w);
    }
    return out;
  },
  block(G, T, attackers) {
    // the attacker's minimax already found the defender's best blocks for this exact attack (deterministic search)
    const p = G._plan;
    if (p && p.attackers?.length === attackers.length && p.attackers.every((a, i) => a === attackers[i]) && p.blocks) return p.blocks;
    return bestBlocks(T.opp, T, attackers, T.opp.life, T.life).blocks;
  },
  chooseTarget(G, S, { removal }) { return bestRemovalTarget(G, S, removal); },
  chooseSacrifice(G, S) { return S.bf.filter(isCreature).sort((a, b) => objValue(a) - objValue(b))[0]; },
  payToSave() { return true; },
};
