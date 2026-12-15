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
import { isCreature, power, toughness, objValue, manaAvailable, canCastNow, legalTarget, canCounter, hexproof, costObj } from "./engine.mjs";
import { sourceColors } from "./mana.mjs";

const cost = (c) => c.m.cost ?? 0;
const instantInteraction = (c) => c.m.counter || c.m.fog || c.m.exileAttackers || c.m.bounceAttackers || c.m.protect || (c.m.trick && !c.m.spellRemoval?.length);

/** Best legal target for a removal mode among the opponent's creatures. */
export function bestRemovalTarget(G, S, rem) {
  if (rem.kind === "edict") return null;
  const opts = S.opp.bf.filter((o) => isCreature(o) && legalTarget(G, S, o, rem) && (rem.kind !== "dmg" || rem.n >= toughness(o) - o.damage) && (rem.kind !== "shrink" || rem.n >= toughness(o)));
  return opts.sort((a, b) => objValue(b) - objValue(a))[0] ?? null;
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
  if (m.creature || m.crew) return { v: (m.value ?? 1) + 1 };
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
    return t ? { v: objValue(t) * 0.6, target: t } : { v: 0 };
  }
  if (m.etb?.any || m.triggers?.length || m.dork || m.extraLand || m.equip || m.dilemmaDrain || m.dilemmaDraw) return { v: cost(c) + 0.5 };
  if (m.dead && !m.spell) return { v: 0.5 };
  return { v: m.spell ? 0 : 0.5 };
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
    const land = S.hand.find((c) => c.m.land);
    if (land && S.landPlayed < 1 + S.bf.filter((o) => o.m.extraLand).length) {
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
    const reserve = Math.min(...S.hand.filter((c) => c.m.counter).map(cost), Infinity);
    const avail = manaAvailable(S);
    let best = null;
    for (const c of S.hand) {
      if (c.m.land || !canCastNow(G, S, c)) continue;
      if (Number.isFinite(reserve) && !c.m.counter && cost(c) > avail - reserve && G.step === "main2") continue; // keep counter mana up going into their turn
      const p = playValue(G, S, c);
      if (p.v > 0 && (!best || p.v > best.v)) best = { ...p, card: c };
    }
    if (best) return { type: "cast", card: best.card, target: best.target, mode: best.mode };
    const eq = S.bf.find((o) => o.m.equip && !o.attachedTo && manaAvailable(S) >= (o.m.equip.cost ?? 1));
    const holder = S.bf.filter(isCreature).sort((a, b) => objValue(b) - objValue(a))[0];
    if (eq && holder) return { type: "equip", eq, target: holder };
    return null;
  },

  respond(G, S) {
    const top = G.stack[G.stack.length - 1];
    // fast path: nothing at instant speed in hand and nothing to crew → pass
    const avail = manaAvailable(S);
    if (!S.hand.some((c) => (c.m.instant || c.m.flash) && (c.m.cost ?? 0) <= avail) && !(G.step === "beginCombat" && G.active === S.name && S.bf.some((o) => o.m.crew))) return null;
    const castable = (f) => S.hand.filter((c) => !c.m.land && f(c) && canCastNow(G, S, c));
    // 1. counter an opponent's spell worth countering
    if (top && top.kind === "spell" && top.controller !== S) {
      const m = top.card.m;
      const hurtsMe = (top.target?.owner === S) || (m.sweep && S.bf.some(isCreature)) || m.spellRemoval?.some((r) => r.kind === "edict");
      const worth = hurtsMe || (m.creature && (m.value ?? 1) >= 3) || (m.cost ?? 0) >= 4;
      if (worth) {
        const ctr = castable((c) => canCounter(c.m, top)).sort((a, b) => cost(a) - cost(b))[0];
        if (ctr) return { type: "cast", card: ctr, target: top };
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
    // 4. opponent's end step: spend leftover mana on instants and flash
    if (!G.stack.length && G.step === "end" && G.active !== S.name) {
      let best = null;
      for (const c of castable((c) => (c.m.instant || c.m.flash) && !instantInteraction(c))) {
        const p = playValue(G, S, c);
        if (p.v > 0 && (!best || p.v > best.v)) best = { ...p, card: c };
      }
      if (best) return { type: "cast", card: best.card, target: best.target, mode: best.mode };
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
