/**
 * Decision layer, v1: a smarter player built on the baseline. Each rule is measured against the
 * baseline on identical games (lib/rules/smart.test.mjs and the PR's table).
 *
 *   tricks    — after blocks, a pump instant on one of our creatures in combat when it turns the fight
 *               (resolveCombat with the pump applied scores better by > 1)
 *   ambush    — instant removal still in hand on the opponent's turn kills the best attacker once attacks
 *               are declared (holding removal back on purpose measured −2.0 points, so it's off)
 *   counters  — counter by threat: anything that hurts us, a creature worth ≥ 3, a spell costing ≥ 4,
 *               or anything once the opponent is down to ≤ 2 cards (no bigger threat is coming); keep the
 *               last counter for a real threat when they still hold a full grip
 *   hold mana — (off: measured −0.2 ±0.4) keep mana for an instant answer going into their turn
 *   lethal    — burn to the face when combat damage already dealt plus burn in hand is lethal
 */
import { resolveCombat } from "../duel.mjs";
import { baselineAgent, bestRemovalTarget, playValue } from "./agent.mjs";
import { isCreature, power, toughness, objValue, manaAvailable, canCastNow, canCounter, legalTarget } from "./engine.mjs";

const cost = (c) => c.m.cost ?? 0;
const instantRemoval = (c) => (c.m.instant || c.m.flash) && c.m.spellRemoval?.length && c.m.spellRemoval[0].kind !== "edict";
const lifeW = (life) => (life <= 0 ? 50 : 0.35 + 3 / Math.max(1, life));

/** Score of the current combat for S (positive is good for S). */
function combatEval(G, S) {
  const atk = G.attackers.filter((o) => o.attacking && o.owner.bf.includes(o));
  const r = resolveCombat(atk, G.blocks);
  const att = G.P[G.active];
  let s = 0;
  for (const o of r.dead) s += o.owner === S ? -objValue(o) : objValue(o);
  const dmg = r.toPlayer * lifeW(att.opp.life - r.toPlayer);
  s += att === S ? dmg : -dmg;
  return s;
}

/** Feature switches, for measuring each rule on its own. */
// Measured one at a time against the baseline (200 games × 4 decks × 5 meta decks, 2026-12-14):
//   holdRemoval −2.0 ±0.5 (killing a creature now beats keeping options open), reserve −0.2 ±0.4 → off;
//   counters +0.2 ±0.2, ambush +0.3 ±0.2 → on; lethal, tricks 0.0 (the meta lists have almost no burn or tricks) → on.
export const SMART = { lethal: true, holdRemoval: false, reserve: false, counters: true, ambush: true, tricks: true };

export const smartAgent = {
  ...baselineAgent,

  main(G, S) {
    const land = baselineAgent.main.call(this, G, S);
    if (land?.type === "land" || land?.type === "loyalty") return land;
    const avail = manaAvailable(S, G);
    // lethal: burn to the face
    const burn = S.hand.filter((c) => c.m.spellRemoval?.some((r) => r.kind === "dmg" && r.anyTarget) && canCastNow(G, S, c));
    const total = burn.reduce((t, c) => t + Math.max(...c.m.spellRemoval.filter((r) => r.anyTarget).map((r) => r.n)), 0);
    if (SMART.lethal && burn.length && total >= S.opp.life) return { type: "cast", card: burn[0], target: "opp" };
    // the best sorcery-speed play, but keep instant removal for their turn
    const theirPower = S.opp.bf.filter(isCreature).reduce((t, o) => t + power(o), 0);
    const answers = S.hand.filter((c) => !c.m.land && (instantRemoval(c) || c.m.counter || c.m.fog || c.m.exileAttackers));
    const reserve = SMART.reserve && answers.length && (G.step === "main2" || !S.bf.some(isCreature)) && (theirPower >= Math.min(6, S.life / 2) || S.hand.some((c) => c.m.counter)) ? Math.min(...answers.map(cost)) : 0;
    let best = null;
    for (const c of S.hand) {
      if (c.m.land || !canCastNow(G, S, c)) continue;
      if (SMART.holdRemoval && instantRemoval(c) && !c.m.creature) continue; // held for their turn
      const p = playValue(G, S, c);
      if (p.v <= 0) continue;
      if (reserve && cost(c) > avail - reserve && p.v < 4.5) continue; // keep the answer up unless this is clearly better
      if (!best || p.v > best.v) best = { ...p, card: c };
    }
    if (best) return { type: "cast", card: best.card, target: best.target, mode: best.mode };
    // nothing else wants the mana: use instant removal now on a real threat
    for (const c of S.hand.filter((c) => instantRemoval(c) && canCastNow(G, S, c))) {
      const p = playValue(G, S, c);
      if (p.v >= 3 && G.step === "main2") return { type: "cast", card: c, target: p.target, mode: p.mode };
    }
    const r = baselineAgent.main.call(this, G, S);
    return r?.type === "equip" || r?.type === "crack" || r?.type === "outletSac" ? r : null;
  },

  respond(G, S) {
    const top = G.stack[G.stack.length - 1];
    const castable = (f) => S.hand.filter((c) => !c.m.land && f(c) && canCastNow(G, S, c));
    // counters by threat
    if (SMART.counters && top && top.kind === "spell" && top.controller !== S) {
      const m = top.card.m;
      const hurtsMe = top.target?.owner === S || (m.sweep && S.bf.filter(isCreature).length >= S.opp.bf.filter(isCreature).length) || m.spellRemoval?.some((r) => r.kind === "edict") || (m.spellRemoval?.some((r) => r.anyTarget) && top.target === "opp");
      const counters = castable((c) => canCounter(c.m, top));
      const big = (m.creature && (m.value ?? 1) >= 3) || (m.cost ?? 0) >= 4 || m.dilemmaDrain || m.dilemmaDraw;
      const lastOne = S.hand.filter((c) => c.m.counter).length === 1 && S.opp.hand.length >= 4;
      if (counters.length && (hurtsMe || big || S.opp.hand.length <= 2) && !(lastOne && !hurtsMe && (m.cost ?? 0) <= 2)) {
        const ctr = counters.sort((a, b) => cost(a) - cost(b))[0];
        return { type: "cast", card: ctr, target: top, mode: ctr.m.modal ? "counter" : null };
      }
    }
    // ambush: kill the best attacker once attacks are declared
    if (SMART.ambush && !G.stack.length && G.step === "declareAttackers" && G.active !== S.name && G.attackers.length) {
      for (const c of castable(instantRemoval)) {
        for (const rem of c.m.spellRemoval) {
          const t = G.attackers.filter((a) => a.attacking && legalTarget(G, S, a, rem) && (rem.kind !== "dmg" || rem.n >= toughness(a) - a.damage) && (rem.kind !== "shrink" || rem.n >= toughness(a))).sort((a, b) => objValue(b) - objValue(a))[0];
          if (t && objValue(t) >= 2) return { type: "cast", card: c, target: t, mode: c.m.modal ? `removal:${c.m.spellRemoval.indexOf(rem)}` : null };
        }
      }
    }
    // tricks after blocks: pump one of our creatures in combat when it turns the fight
    if (SMART.tricks && !G.stack.length && G.step === "declareBlockers" && (G.blocks?.size ?? 0) > 0) {
      const tricks = castable((c) => c.m.trick);
      if (tricks.length) {
        const mine = [...G.blocks].flatMap(([a, bl]) => [a, ...bl]).filter((o) => o.owner === S && S.bf.includes(o));
        const before = combatEval(G, S);
        let best = null;
        for (const c of tricks) for (const o of mine) {
          o.temp += c.m.trick.p; o.eqT += c.m.trick.t;
          const gain = combatEval(G, S) - before;
          o.temp -= c.m.trick.p; o.eqT -= c.m.trick.t;
          if (gain > 1 && (!best || gain > best.gain)) best = { gain, c, o };
        }
        if (best) return { type: "cast", card: best.c, target: best.o, mode: best.c.m.modal ? "trick" : null };
      }
    }
    return baselineAgent.respond.call(this, G, S);
  },
};
