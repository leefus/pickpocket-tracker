/**
 * Rules-layer card models. Starts from the duel sim's text reading (duelModel, so every pattern the
 * app learns works here too) and adds what only a rules engine with priority can use:
 *   instant / flash        — CR 117.1a, 702.8: cast any time you have priority
 *   counter                — CR 701.6: "counter target spell" with its conditions and "unless … pays"
 *   fog                    — CR 615: "prevent all combat damage" (all, or to you and your creatures)
 *   exileAttackers / bounceAttackers — Settle the Wreckage, Aetherize
 *   bounce                 — "return target creature/nonland permanent to its owner's hand"
 * Works for any card: it only reads Oracle text and the type line.
 */
import { duelModel } from "../duel.mjs";
import { parseList } from "../decklist.mjs";
import { indexCards } from "../pretest.mjs";
import { parseCost, landMana } from "./mana.mjs";

const typeLine = (c) => String(c.type_line ?? c.card_faces?.[0]?.type_line ?? "").split(" // ")[0];
const textOf = (c) => String(c.oracle_text ?? c.card_faces?.[0]?.oracle_text ?? "").replace(/\([^)]*\)/g, "");
const num = (s) => ({ a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, x: 0 }[String(s).toLowerCase()] ?? (Number(s) || 0));

/** The rules-only extras for one card. Returns { fields, seen } where seen counts clauses newly understood. */
export function rulesExtras(card) {
  const ty = typeLine(card), t = textOf(card);
  const kw = (card.keywords ?? []).map((k) => k.toLowerCase());
  const x = { instant: /\bInstant\b/.test(ty), flash: kw.includes("flash") || /(^|\n)Flash\b/.test(t) };
  let seen = 0;
  const ctr = /counter target (noncreature |creature |instant or sorcery |activated or triggered |)?(spell|ability)( with mana value (\d+)( or less| or greater)?)?/i.exec(t);
  if (ctr && /spell/i.test(ctr[2])) {
    const unless = /unless its controller pays \{(\d+)\}/i.exec(t);
    x.counter = { only: (ctr[1] || "").trim().toLowerCase() || "any", mv: ctr[4] ? +ctr[4] : null, mvDir: ctr[5]?.trim() ?? (ctr[4] ? "exact" : null), unless: unless ? +unless[1] : 0 };
    seen++;
    if (/If that spell is countered this way, exile it instead/i.test(t)) (x.counter.exile = true), seen++;
  } else if (ctr) { x.counterAbility = true; seen++; }
  if (/prevent all combat damage that would be dealt this turn/i.test(t)) (x.fog = { all: true }), seen++;
  else if (/prevent all (combat )?damage that would be dealt to you and creatures you control this turn by creatures/i.test(t)) (x.fog = { side: true }), seen++;
  if (/exile all attacking creatures target player controls/i.test(t)) (x.exileAttackers = true), seen++;
  if (/return all attacking creatures to their owner'?s'? hands?/i.test(t)) (x.bounceAttackers = true), seen++;
  const b = /return (up to one )?target (creature|nonland permanent|artifact or creature|creature or vehicle)( an opponent controls| you don't control)? to its owner's hand/i.exec(t);
  if (b) (x.bounce = { what: b[2].toLowerCase() }), seen++;
  const tr = /target creature( you control)? gets \+(\d+)\/\+(\d+)(?: and gains ([a-z, ]+?))? until end of turn/i.exec(t);
  if (tr) {
    const kw = (tr[4] ?? "").toLowerCase();
    x.trick = { p: +tr[2], t: +tr[3], firstStrike: /first strike/.test(kw), trample: /trample/.test(kw), lifelink: /lifelink/.test(kw), indestructible: /indestructible/.test(kw), deathtouch: /deathtouch/.test(kw) };
    seen++;
    if (/until end of turn\. Untap it\./i.test(t)) (x.trick.untap = true), seen++;
  }
  // Peace in Our Time: each player may draw at their beginning of combat; if they do they can't attack and it gets a counter
  const peace = /At the beginning of combat on each player's turn, that player may draw a card\. If they do, they can't attack this turn and you put a (\w+) counter on this enchantment[\s\S]*?if this enchantment has (\w+) or more \1 counters on it, you win the game/i.exec(t);
  if (peace) (x.peace = { win: num(peace[2]) || 12 }), (seen += 2);
  // The Needs of the Many: sacrifice a creature as an additional cost; team hexproof + indestructible; prevent all damage to you
  if (/As an additional cost to cast this spell, sacrifice a creature/i.test(t)) x.sacCost = true;
  if (/creatures you control gain hexproof and indestructible until end of turn/i.test(t)) (x.teamShield = true), seen++;
  if (/prevent all damage that would be dealt to you this turn/i.test(t)) (x.fog = { ...(x.fog ?? {}), player: true }), seen++;
  // Morningtide's Light: prevent all damage to you until your next turn
  if (/until your next turn, prevent all damage that would be dealt to you/i.test(t)) (x.fog = { ...(x.fog ?? {}), player: true, untilNext: true }), seen++;
  // Split Up: destroy all tapped creatures / destroy all untapped creatures
  if (/destroy all tapped creatures/i.test(t) && /destroy all untapped creatures/i.test(t)) (x.splitUp = true), seen++;
  // what removal hands the opponent: Erode's basic land, Settle's lands per creature, Get Lost's Map tokens
  if (/Its controller may search their library for a basic land card, put it onto the battlefield tapped/i.test(t)) (x.giftLand = 1), seen++;
  if (/That player may search their library for that many basic land cards/i.test(t)) (x.giftLandPerExiled = true), seen++;
  const maps = /Its controller creates (a|an|one|two|three) Map tokens?/i.exec(t);
  if (maps) (x.giftMaps = num(maps[1])), seen++;
  const draw = /draw (a|an|one|two|three|\d+) cards?/i.exec(t);
  if (draw) x.drawN = num(draw[1]);
  return { fields: x, seen };
}

/** Full rules model: duelModel + extras. textSeen is raised for the clauses only the rules layer reads. */
export function rulesModel(card) {
  const m = { ...duelModel(card) };
  m.manaCost = parseCost(card.mana_cost ?? card.card_faces?.[0]?.mana_cost);
  const total = m.manaCost.generic + m.manaCost.pips.length;
  if (/(^|\n)Spree\b/.test(card.oracle_text ?? "") && (m.cost ?? 0) > total) m.manaCost = { ...m.manaCost, generic: m.manaCost.generic + (m.cost - total) }; // at least one mode's cost (702.172)
  else if (!m.land && total > 0) m.cost = total; // split/room cards: the face you cast (709.3)
  if (m.land || m.dork || /\{T\}[^:]*: Add /.test(card.oracle_text ?? "")) m.mana = landMana(card);
  const { fields, seen } = rulesExtras(card);
  Object.assign(m, fields);
  if (seen) {
    const lines = textOf(card).split("\n").filter((l) => l.trim()).length || 1;
    m.textSeen = Math.min(1, (m.textSeen ?? 0) + seen / lines);
    if (m.dead && (m.counter || m.fog || m.exileAttackers || m.bounceAttackers || m.bounce || m.trick || m.peace || m.splitUp)) m.dead = false;
  }
  return m;
}

/** Same shape as buildDuelDeck: one shared model object per card name. */
export function buildRulesDeck(mainText, cards) {
  const idx = indexCards(cards);
  const models = new Map();
  const out = [];
  for (const { qty, name } of parseList(mainText).cards) {
    const card = idx.get(name.toLowerCase());
    if (!models.has(name)) models.set(name, card ? rulesModel(card) : { name, land: true, entry: "untapped", triggers: [], cost: 0, power: 0, toughness: 0, value: 0, mana: landMana({ name, type_line: /^(Plains|Island|Swamp|Mountain|Forest)$/.test(name) ? `Basic Land — ${name}` : "Land" }) });
    for (let i = 0; i < qty; i++) out.push(models.get(name));
  }
  // fetch lands find a basic land in this deck: they make those colors
  const basics = [...new Set([...models.values()].filter((m) => m.mana?.basic).map((m) => m.mana.base).join(""))].join("");
  for (const m of models.values()) if (m.mana?.fetch) m.mana = { ...m.mana, base: basics || "WUBRG" };
  return out;
}
