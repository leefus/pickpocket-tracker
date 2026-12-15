/**
 * Public API of the rules layer — the same shape as lib/duel.mjs, so the app can switch over:
 *   buildRulesDeck(mainText, cards), playRules(order0, order1, opts), matchupRules(deckA, deckB, opts),
 *   pairedWin (re-exported), rulesCoverage(deck).
 */
import { rng } from "../goldfish.mjs";
import { pairedWin } from "../duel.mjs";
import { newGame, runGame } from "./engine.mjs";
import { baselineAgent } from "./agent.mjs";
import { smartAgent } from "./smart.mjs";
export { baselineAgent, smartAgent };
export { buildRulesDeck, rulesModel } from "./cards.mjs";
export { pairedWin };

const shuffle = (a, r) => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };

/** One game; order0 is on the play. */
/** Default players: the decision layer (smartAgent) on both sides. */
export function playRules(order0, order1, { r = Math.random, log = null, maxTurn = 20, agents = [smartAgent, smartAgent] } = {}) {
  return runGame(newGame(order0, order1, { agents, r, log, maxTurn }));
}

/** Same output as lib/duel.mjs matchup (win rate for A, paired results), so pairedWin works across versions. */
export function matchupRules(deckA, deckB, { games = 600, seed0 = 1, agents } = {}) {
  const res = [];
  for (let g = 0; g < games; g++) {
    const r = rng(seed0 + g * 7919);
    const a = shuffle([...deckA], r), b = shuffle([...deckB], r);
    const aPlay = g % 2 === 0;
    const out = aPlay ? playRules(a, b, { r, agents }) : playRules(b, a, { r, agents: agents ? [agents[1], agents[0]] : undefined });
    const aWon = out.winner == null ? 0.5 : (out.winner === 0) === aPlay ? 1 : 0;
    res.push({ aWon, aPlay, turns: out.turns, reason: out.reason ?? "life" });
  }
  const rate = (xs) => (xs.length ? xs.reduce((s, x) => s + x.aWon, 0) / xs.length : null);
  const all = rate(res);
  const se = Math.sqrt(Math.max(1e-9, all * (1 - all)) / res.length);
  return { games, win: +all.toFixed(3), se: +se.toFixed(3), onPlay: +rate(res.filter((x) => x.aPlay)).toFixed(3), onDraw: +rate(res.filter((x) => !x.aPlay)).toFixed(3), avgTurns: +(res.reduce((s, x) => s + x.turns, 0) / res.length).toFixed(1), reasons: res.reduce((m, x) => ((m[x.reason] = (m[x.reason] ?? 0) + 1), m), {}), results: res.map((x) => x.aWon) };
}

/** Share of a deck's nonland text the rules layer understands (copy-weighted). */
export function rulesCoverage(deck) {
  const nl = deck.filter((m) => !m.land);
  return nl.length ? +(nl.reduce((s, m) => s + (m.textSeen ?? 1), 0) / nl.length).toFixed(2) : 1;
}
