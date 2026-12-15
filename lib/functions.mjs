/**
 * Card functions: what job each card does, for every card in Standard.
 *
 * Roles (lib/roles.mjs) are about synergy — what a card produces and what pays it off.
 * Functions are about the job a card does in a game: kill a creature, counter a spell,
 * draw cards, wipe the board, make tokens… A card can have several functions.
 *
 *   functionsOf(card)        → sorted list of function ids
 *   groupCards(cards)        → cards with exactly the same functions (and broad type) grouped
 *   neighbours(cards, card)  → the most similar cards by Jaccard similarity of functions
 *   curriculum(cards, read)  → per function, cards ordered by text length (simplest first),
 *                              with the "frontier": the first card the sim can't fully read
 *   lessons(cards, read)     → unread clauses ranked by how many cards learning them would unlock
 *
 * Exact-signature groups are a partition (an equivalence relation). "Similar" by a Jaccard
 * threshold is not transitive, so it can't be used to partition; it's only used for neighbours.
 * Both facts are checked in claude/FunctionGroupsCheck.lean.
 *
 * The induction idea: understand the shortest card in a function first, then each longer card
 * is the cards before it plus (ideally) one new clause. A card is "understood" when the sim
 * reads every one of its clauses; the next thing to teach is the unread clause that would
 * complete the most cards.
 */
import { ownText, typeOf } from "./autoedges.mjs";

const front = (ty) => String(ty).split(" // ")[0];
const isCreatureType = (ty) => /\bCreature\b/.test(front(ty));
const isSpellType = (ty) => /\b(Instant|Sorcery)\b/.test(front(ty));

/** [id, label, test(text, type, card)]. Text has reminder text removed and the card's own name replaced by "this". */
export const FUNCTIONS = [
  // interaction
  ["kill", "Kills or exiles a creature/permanent", (t) => /\b(destroy|exile) (up to one )?(other )?target (non\w+ )?(creature|permanent|nonland permanent|creature or planeswalker|artifact or creature)/i.test(t)],
  ["damage", "Damages a creature", (t) => /deals? (\d+|x|damage equal[^.]*?) (damage )?to (any target|target creature|up to one target creature|target creature or planeswalker|another target creature)/i.test(t)],
  ["shrink", "Gives -N/-N to a creature", (t) => /target creature[^.]* gets -\d+\/-\d+/i.test(t)],
  ["edict", "Makes the opponent sacrifice", (t) => /(each|target) (opponent|player)s? sacrifices?/i.test(t)],
  ["fight", "Fight or bite", (t) => /\bfights?\b|deals damage equal to its power to (another |up to one )?target creature/i.test(t)],
  ["bounce", "Returns a permanent to hand", (t) => /return (up to (one|two) )?(target|another target) (nonland permanent|creature|permanent|artifact|enchantment)[^.]* to (its|their) owner'?s? hand/i.test(t)],
  ["tap", "Taps or stuns", (t) => /\btap (up to (one|two) )?target (creature|artifact or creature|permanent)|stun counter|doesn't untap/i.test(t)],
  ["wipe", "Board wipe", (t) => /\b(destroy|exile) all (other )?(creatures|nonland permanents)|damage to each (other )?creature|(all|each) (other )?creatures?[^.]* gets? -\d+\/-\d+/i.test(t)],
  ["counter", "Counters a spell or ability", (t) => /\bcounter target (\w+ )*(spell|ability)/i.test(t)],
  ["fog", "Prevents combat damage", (t) => /prevent all (combat )?damage/i.test(t)],
  ["discard", "Makes the opponent discard", (t) => /(each|target) opponents? (reveals|discards)|opponent discards/i.test(t)],
  ["gravehate", "Exiles from graveyards", (t) => /exile (target card|all cards|up to \w+ target cards?|each opponent's graveyard|target player's graveyard)[^.]*graveyard/i.test(t)],
  ["protect", "Protects your stuff", (t) => /gains? (hexproof|indestructible|protection)|ward\b/i.test(t)],
  ["steal", "Takes control", (t) => /gain control of/i.test(t)],
  // resources
  ["draw", "Draws cards", (t) => /\bdraws? (a|an|one|two|three|\d+|x) cards?|draw cards equal/i.test(t)],
  ["select", "Card selection (look at top, scry, surveil)", (t) => /look at the top|\bscry \d|\bsurveil \d/i.test(t)],
  ["tutor", "Searches the library for a card", (t) => /search your library for (a|an|up to)(?! basic land)/i.test(t)],
  ["recursion", "Returns cards from the graveyard", (t) => /return [^.]*from your graveyard|cast [^.]*from your graveyard|flashback|from your graveyard to (the battlefield|your hand)/i.test(t)],
  ["ramp", "Ramp / extra mana", (t, ty) => /search your library for [^.]*basic land[^.]*battlefield|play an additional land|\{T\}: Add \{/i.test(t) && !/\bLand\b/.test(front(ty))],
  ["treasure", "Makes Treasure", (t) => /Treasure token/i.test(t)],
  ["tokens", "Makes creature tokens", (t) => /create[^.]*creature tokens?/i.test(t)],
  ["anthem", "Pumps your team", (t) => /(other )?creatures you control get \+\d+\/\+\d+|(other )?\w+s? you control get \+\d+\/\+\d+/i.test(t)],
  ["counters", "+1/+1 counters", (t) => /\+1\/\+1 counters?/i.test(t)],
  ["pump", "Pumps one creature", (t) => /target creature (you control )?gets \+\d+\/\+\d+/i.test(t)],
  ["lifegain", "Gains life", (t) => /you gain (\d+|x|that much|life)/i.test(t)],
  // threats and win axes
  ["evasion", "Evasive body", (t, ty, c) => isCreatureType(ty) && /\b(flying|menace|trample|can't be blocked)\b/i.test(t + " " + (c.keywords ?? []).join(" "))],
  ["bigbody", "Big body (power 4+)", (t, ty, c) => isCreatureType(ty) && Number(c.power ?? c.card_faces?.[0]?.power ?? 0) >= 4],
  ["haste", "Haste", (t, ty, c) => /\bhaste\b/i.test(t + " " + (c.keywords ?? []).join(" "))],
  ["burn", "Damages players", (t) => /damage to (each opponent|target opponent|target player|any target|each player|defending player)/i.test(t)],
  ["drain", "Life loss for opponents", (t) => /(each|target) opponents? loses? (\d+|x|life)/i.test(t)],
  ["mill", "Mills the opponent", (t) => /(target player|each opponent|target opponent|any number of target players)[^.]* mills?/i.test(t)],
  // engines
  ["etb", "Enters-the-battlefield trigger", (t) => /when(ever)? (this|another)[^,]* enters/i.test(t)],
  ["death", "Death / sacrifice payoff", (t) => /whenever [^,]*(dies|you sacrifice)/i.test(t)],
  ["sacoutlet", "Sacrifice outlet", (t) => /sacrifice (a|another|an) (creature|artifact|permanent)[^:]*:/i.test(t)],
  ["landfall", "Landfall", (t) => /landfall|whenever a land (you control )?enters/i.test(t)],
  ["spells", "Spell-cast payoff", (t) => /whenever you cast (an? )?(instant|sorcery|noncreature|spell)/i.test(t)],
  ["attack", "Attack trigger", (t) => /whenever [^,]* attacks/i.test(t)],
  ["modal", "Modal / dilemma", (t) => /(^|\n)([A-Z][^\n—]*— )?Choose (one|two|three|one or both|one or more)\b|\bSpree\b|\bTiered\b|\bdilemma\b/.test(t)],
  ["costdown", "Cost reducer", (t) => /costs? \{?\d*\}? ?less to cast|cost \{\d\} less/i.test(t)],
  ["copy", "Copies spells or permanents", (t) => /\bcopy (it|target|that)|create a token that's a copy/i.test(t)],
];
export const LABEL = Object.fromEntries(FUNCTIONS.map(([id, l]) => [id, l]));

/** Sorted function ids for a card. */
export function functionsOf(card) {
  const t = ownText(card), ty = typeOf(card);
  return FUNCTIONS.filter(([, , f]) => { try { return f(t, ty, card); } catch { return false; } }).map(([id]) => id).sort();
}

/** Broad type, so a creature that kills on entering isn't grouped with a removal spell. */
export function broadType(card) {
  const ty = front(typeOf(card));
  if (/\bLand\b/.test(ty)) return "land";
  if (isCreatureType(ty)) return "creature";
  if (isSpellType(ty)) return "spell";
  if (/\bPlaneswalker\b/.test(ty)) return "planeswalker";
  return "permanent";
}

/** The group key: exact function signature plus broad type. Equal keys ⇔ same group (a partition). */
export const groupKey = (card, fns = functionsOf(card)) => `${broadType(card)}|${fns.join("+") || "vanilla"}`;

/** Priority for a card's primary job: interaction first, then card flow, then bodies. */
export const PRIMARY = ["wipe", "counter", "fog", "kill", "edict", "fight", "shrink", "damage", "bounce", "steal", "tap", "discard", "gravehate",
  "tutor", "draw", "select", "recursion", "ramp", "treasure", "tokens", "anthem", "copy", "costdown", "mill", "drain", "burn",
  "landfall", "spells", "death", "sacoutlet", "attack", "etb", "modal", "counters", "pump", "protect", "lifegain", "haste", "evasion", "bigbody"];
export const primaryOf = (fns) => PRIMARY.find((p) => fns.includes(p)) ?? "vanilla";
/** Family: broad type + primary job. Coarser than groups; still a partition. */
export const familyKey = (card, fns = functionsOf(card)) => `${broadType(card)}|${primaryOf(fns)}`;

export function groupCards(cards) {
  const g = new Map();
  for (const c of cards) {
    const k = groupKey(c);
    if (!g.has(k)) g.set(k, []);
    g.get(k).push(c.name);
  }
  return [...g].map(([key, names]) => ({ key, type: key.split("|")[0], functions: key.split("|")[1] === "vanilla" ? [] : key.split("|")[1].split("+"), cards: names.sort() }))
    .sort((a, b) => b.cards.length - a.cards.length || a.key.localeCompare(b.key));
}

export const jaccard = (a, b) => {
  const A = new Set(a), B = new Set(b);
  const inter = [...A].filter((x) => B.has(x)).length, uni = new Set([...A, ...B]).size;
  return uni ? inter / uni : 1;
};

/** The k cards with the most similar functions (same broad type first). */
export function neighbours(cards, card, k = 5, fnsOf = functionsOf, typeOfCard = broadType) {
  const f = fnsOf(card), bt = typeOfCard(card);
  return cards.filter((c) => c.name !== card.name)
    .map((c) => ({ name: c.name, sim: jaccard(f, fnsOf(c)) + (typeOfCard(c) === bt ? 0.001 : 0) }))
    .sort((a, b) => b.sim - a.sim || a.name.localeCompare(b.name)).slice(0, k)
    .map((x) => ({ name: x.name, sim: Math.round(Math.min(1, x.sim) * 100) / 100 }));
}

/**
 * A card's clauses: ability lines split into sentences, with the card's name as "this" and
 * numbers as N, so the same clause on different cards matches ("deals N damage to any target.").
 */
export function clauses(card) {
  const t = ownText(card).replace(/\r/g, "");
  const out = [];
  for (const line of t.split("\n").map((l) => l.trim()).filter(Boolean)) {
    if (/^•/.test(line)) { out.push(norm(line.replace(/^•\s*/, ""))); continue; }
    // a keyword line ("Flying, vigilance") is one clause per keyword
    if (/^[A-Z][a-z]+( [a-z]+)?(, [a-z]+( [a-z]+)?)*$/.test(line) && line.length < 60) { for (const k of line.split(", ")) out.push(norm(k)); continue; }
    for (const s of line.split(/(?<=\.)\s+(?=[A-Z])/)) if (s.trim()) out.push(norm(s));
  }
  return out;
}
const norm = (s) => s.trim().replace(/\b\d+\b/g, "N").replace(/\{(\d+)\}/g, "{N}").replace(/\s+/g, " ");

const textLen = (card) => ownText(card).length;

/**
 * Per function: the cards with that function, simplest (shortest text) first, each marked
 * understood or not, and the frontier — the first card that isn't understood.
 * `read(clause, card)` says whether the sim reads a clause.
 */
export function curriculum(cards, read) {
  const info = new Map(cards.map((c) => {
    const cl = clauses(c);
    const unknown = [...new Set(cl.filter((x) => !read(x, c)))];
    return [c.name, { card: c, fns: functionsOf(c), len: textLen(c), clauses: cl, unknown }];
  }));
  const out = {};
  for (const [id] of FUNCTIONS) {
    const list = [...info.values()].filter((x) => x.fns.includes(id)).sort((a, b) => a.len - b.len || a.card.name.localeCompare(b.card.name));
    const understood = list.filter((x) => !x.unknown.length).length;
    const frontier = list.find((x) => x.unknown.length);
    out[id] = {
      label: LABEL[id], cards: list.length, understood, share: list.length ? Math.round((1000 * understood) / list.length) / 1000 : 1,
      frontier: frontier ? { name: frontier.card.name, unknown: frontier.unknown } : null,
      order: list.map((x) => ({ name: x.card.name, len: x.len, unknown: x.unknown.length })),
    };
  }
  return { info, byFunction: out };
}

/**
 * Lessons: unread clauses ranked by how many cards they'd complete — cards whose ONLY unread
 * clause is this one (the induction step). `weight(name)` can favour cards that are played.
 */
export function lessons(info, weight = () => 1, top = 50) {
  const unlock = new Map(), appear = new Map();
  for (const [name, x] of info) {
    for (const u of x.unknown) appear.set(u, (appear.get(u) ?? 0) + weight(name));
    if (x.unknown.length === 1) {
      const u = x.unknown[0];
      if (!unlock.has(u)) unlock.set(u, { clause: u, unlocks: 0, weighted: 0, examples: [] });
      const e = unlock.get(u);
      e.unlocks++; e.weighted += weight(name);
      if (e.examples.length < 3) e.examples.push(name);
    }
  }
  return [...unlock.values()].map((e) => ({ ...e, appearsIn: appear.get(e.clause) ?? 0 }))
    .sort((a, b) => b.weighted - a.weighted || b.unlocks - a.unlocks || a.clause.localeCompare(b.clause)).slice(0, top);
}
