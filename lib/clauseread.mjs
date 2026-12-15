/**
 * Does the duel sim read a clause? Rebuild a one-clause card with the original card's type, body
 * and keywords, run it through duelModel, and see if the model used it. Cached per type + clause.
 */
import { duelModel } from "./duel.mjs";
import { typeOf } from "./autoedges.mjs";

const cache = new Map();
const STRUCT = /^(Choose (one|two|three|one or both|one or more)( that hasn't been chosen)?( at random)? —|Tiered|Spree)$/;
const KW = /^(flying|menace|trample|deathtouch|lifelink|vigilance|haste|reach|first strike|double strike|defender|flash|hexproof|indestructible|ward)\b/i;

export function simReads(clause, card) {
  const type = typeOf(card).split(" // ")[0];
  const key = type.replace(/ — .*/, "") + "|" + clause;
  if (cache.has(key)) return cache.get(key);
  let ok = false;
  if (KW.test(clause)) ok = true; // keywords are read from card.keywords
  else if (STRUCT.test(clause)) ok = true; // mode headers: the modes themselves are probed one by one
  else {
    const text = clause.replace(/\bN\b/g, "2").replace(/^./, (c) => c.toUpperCase()).replace(/\bthis\b/g, "this creature");
    try {
      const m = duelModel({ name: "Probe", cmc: 2, type_line: type, oracle_text: text, power: card.power ?? card.card_faces?.[0]?.power, toughness: card.toughness ?? card.card_faces?.[0]?.toughness, keywords: [] });
      ok = (m.textSeen ?? 0) >= 0.5;
    } catch { ok = false; }
  }
  cache.set(key, ok);
  return ok;
}
