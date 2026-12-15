/**
 * Colored mana for the rules engine (CR 106 mana, 107.4 mana symbols, 202 mana cost, 605 mana abilities).
 *
 *   parseCost("{2}{U}{B}")  → { generic: 2, pips: ["U", "B"] }   hybrid {U/B} → "UB" (either), {2/W} → "W",
 *                              Phyrexian {B/P} → "B" (the 2-life option isn't used), {X} → 0, {C} → "C"
 *   landMana(card)          → { base: "UB", cond: [{ colors: "B", types: ["Island","Swamp"] } | { colors, basic: true }], types }
 *   sourceColors(o, S, G)   → the colors an untapped source can make right now
 *   canPay / payCost        → exact matching of colored pips to sources (small bipartite search), generic from the rest
 *
 * Fetch lands make the colors of the basic lands in their deck (the land they'd find).
 * Mana only for instant and sorcery spells (Great Hall) counts when paying for those. Simplified (flagged): other
 * mana that may only be spent on some spells ("Spend this mana only …") is treated as
 * colorless; Starting Town's life payment and Multiversal Passage's chosen type are treated as any color.
 */
const BASIC = { Plains: "W", Island: "U", Swamp: "B", Mountain: "R", Forest: "G" };
const COLORS = "WUBRG";

export function parseCost(s) {
  const out = { generic: 0, pips: [] };
  for (const [, sym] of String(s ?? "").split(" // ")[0].matchAll(/\{([^}]+)\}/g)) { // front face only (709.3, 712)
    if (/^\d+$/.test(sym)) out.generic += +sym;
    else if (sym === "X" || sym === "Y") continue;
    else if (/^[WUBRGC]$/.test(sym)) out.pips.push(sym);
    else if (/^[WUBRG]\/[WUBRG]$/.test(sym)) out.pips.push(sym.replace("/", ""));
    else if (/^\d\/[WUBRG]$/.test(sym)) out.pips.push(sym.slice(-1));
    else if (/^[WUBRG]\/P$/.test(sym)) out.pips.push(sym[0]);
    else if (sym === "S") out.generic += 1;
  }
  return out;
}
const colorsIn = (s) => {
  if (/one mana of any color|mana of any one color/i.test(s)) return COLORS + "C";
  return [...new Set([...s.matchAll(/\{([WUBRGC])\}/g)].map((m) => m[1]))].join("");
};

/** What a land or mana creature/artifact can produce, from its Oracle text, produced_mana and land types. */
export function landMana(card) {
  const ty = String(card.type_line ?? card.card_faces?.[0]?.type_line ?? "").split(" // ")[0];
  const sub = (ty.split(" — ")[1] ?? "").split(" ");
  const types = sub.filter((t) => BASIC[t]);
  const text = String(card.oracle_text ?? card.card_faces?.[0]?.oracle_text ?? "");
  let base = "", spellOnly = "", spellExtra = 0;
  const cond = [];
  for (const line of text.split("\n")) {
    if (!/Add \{|Add one mana|Add two mana/i.test(line)) continue;
    const head = line.split(/Activate only|Spend this mana only/i)[0];
    let cols = colorsIn(head);
    if (/Spend this mana only to cast (an )?instant (or|and) sorcery spells?/i.test(line)) { spellOnly += cols.replace("C", ""); if (/Add (\{[WUBRG]\}){2}/.test(head)) spellExtra = 1; continue; } // Great Hall: colors for instants and sorceries
    if (/Spend this mana only/i.test(line)) cols = cols.includes("C") ? "C" : ""; // other restrictions: not counted
    const need = /Activate only if you control an? (\w+)(?: or an? (\w+))?/i.exec(line);
    if (need) cond.push({ colors: cols, types: [need[1], need[2]].filter(Boolean) });
    else if (/Activate only if this land entered this turn or if you control a basic land/i.test(line)) cond.push({ colors: cols, basic: true });
    else base += cols;
  }
  for (const t of types) base += BASIC[t];
  if (/choose a basic land type/i.test(text)) { base += COLORS; types.push(...Object.keys(BASIC)); } // Multiversal Passage
  // a fetch land makes mana by finding a basic: its colors are the deck's basic colors (filled in by the deck builder)
  const fetch = /search your library for (a|up to one) basic land card/i.test(text) && !base;
  if (!base && !cond.length && !fetch) base = (card.produced_mana ?? []).join("") || (BASIC[card.name] ?? "");
  return { base: [...new Set(base)].join(""), cond, types, basic: /\bBasic\b/.test(ty), fetch, ...(spellOnly && { spellOnly: [...new Set(spellOnly)].join("") }), ...(spellExtra && { spellExtra }) };
}

/** Colors an untapped source can make now. G.turn and o.enteredTurn decide "entered this turn". */
export function sourceColors(o, S, G, forSpell = false) {
  const mm = o.m.mana;
  if (!mm) return "C";
  let c = mm.base + (forSpell && mm.spellOnly ? mm.spellOnly : "");
  for (const k of mm.cond) {
    const ok = k.basic ? (o.enteredTurn === G?.turn || S.bf.some((x) => x.m.mana?.basic)) : S.bf.some((x) => x !== o && x.m.mana?.types?.some((t) => k.types.includes(t)));
    if (ok) c += k.colors;
  }
  return c || "C";
}

/** Untapped mana sources: [{ o | "treasure", colors }]. */
export function sources(S, G, forSpell = false) {
  const out = [];
  const locked = !!G?.P?.some((P) => P.bf.some((x) => x.m.lockActivated)); // Clarion Conqueror: no artifact or creature abilities
  for (const o of S.bf) {
    if (o.tapped) continue;
    if (o.m.land && !o.animated) out.push({ o, colors: sourceColors(o, S, G, forSpell) });
    else if (o.m.dork && !(o.sick && o.m.creature) && !(locked && (o.m.creature || !o.m.land))) {
      out.push({ o, colors: sourceColors(o, S, G, forSpell) });
      if (forSpell && o.m.mana?.spellExtra) out.push({ o, colors: o.m.mana.spellOnly }); // Tablet of Discovery: {R}{R} for instants and sorceries
    }
  }
  if (!locked) for (let i = 0; i < S.treasures; i++) out.push({ o: "treasure", colors: COLORS });
  return out;
}

/** Assign each pip a distinct source (DFS, most constrained pip first, least flexible source first). */
function match(srcs, pips) {
  const order = pips.map((p, i) => ({ p, i, n: srcs.filter((s) => [...p].some((c) => s.colors.includes(c))).length })).sort((a, b) => a.n - b.n);
  const idx = srcs.map((s, i) => i).sort((a, b) => (srcs[a].o === "treasure") - (srcs[b].o === "treasure") || srcs[a].colors.length - srcs[b].colors.length);
  const used = new Set(), pick = new Array(pips.length);
  const dfs = (k) => {
    if (k === order.length) return true;
    const { p, i } = order[k];
    for (const j of idx) {
      if (used.has(j) || ![...p].some((c) => srcs[j].colors.includes(c))) continue;
      used.add(j); pick[i] = j;
      if (dfs(k + 1)) return true;
      used.delete(j);
    }
    return false;
  };
  return dfs(0) ? pick : null;
}
const asCost = (c) => (typeof c === "number" ? { generic: c, pips: [] } : c ?? { generic: 0, pips: [] });

export function canPay(S, G, cost) {
  const c = asCost(cost), srcs = sources(S, G, !!c.spell);
  if (srcs.length < c.generic + c.pips.length) return false;
  return !!match(srcs, c.pips);
}
/** Tap sources for a cost; returns false (and taps nothing) if it can't be paid. */
export function payCost(S, G, cost, onTreasure) {
  const c = asCost(cost), srcs = sources(S, G, !!c.spell);
  if (srcs.length < c.generic + c.pips.length) return false;
  const pick = match(srcs, c.pips);
  if (!pick) return false;
  const used = new Set(pick);
  // generic: colorless and one-color sources first, Treasures last
  const rest = srcs.map((s, i) => i).filter((i) => !used.has(i)).sort((a, b) => (srcs[a].o === "treasure") - (srcs[b].o === "treasure") || srcs[a].colors.length - srcs[b].colors.length);
  for (let k = 0; k < c.generic; k++) used.add(rest[k]);
  for (const i of used) {
    if (srcs[i].o === "treasure") { S.treasures--; onTreasure?.(); } else srcs[i].o.tapped = true;
  }
  return true;
}
