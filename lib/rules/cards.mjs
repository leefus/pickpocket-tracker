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
import { duelModel, frontFace } from "../duel.mjs";
import { parseList } from "../decklist.mjs";
import { indexCards } from "../pretest.mjs";
import { parseCost, landMana } from "./mana.mjs";
import { parseEffect, parseRemoval } from "../goldfish.mjs";

const typeLine = (c) => String(c.type_line ?? c.card_faces?.[0]?.type_line ?? "").split(" // ")[0];
const textOf = (c) => String(c.oracle_text ?? c.card_faces?.[0]?.oracle_text ?? "").replace(/\([^)]*\)/g, "");
const num = (s) => ({ a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, x: 0 }[String(s).toLowerCase()] ?? (Number(s) || 0));

/** The rules-only extras for one card. Returns { fields, seen } where seen counts clauses newly understood. */
export function rulesExtras(card) {
  const ty = typeLine(card), t = textOf(card);
  const kw = (card.keywords ?? []).map((k) => k.toLowerCase());
  const x = { instant: /\bInstant\b/.test(ty), flash: kw.includes("flash") || /(^|\n)Flash\b/.test(t) };
  let seen = 0;
  const ctr = /counter target (noncreature |creature or enchantment |creature |instant or sorcery |activated or triggered |)?(spell|ability)( with mana value (\d+)( or less| or greater)?)?/i.exec(t);
  if (ctr && /spell/i.test(ctr[2])) {
    const unless = /unless its controller pays \{(\d+)\}/i.exec(t);
    x.counter = { only: (ctr[1] || "").trim().toLowerCase().replace("creature or enchantment", "creature") || "any", mv: ctr[4] ? +ctr[4] : null, mvDir: ctr[5]?.trim() ?? (ctr[4] ? "exact" : null), unless: unless ? +unless[1] : 0 };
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
  // 306 / 606: planeswalkers — loyalty, one loyalty ability per turn at sorcery speed
  if (/\bPlaneswalker\b/.test(ty)) {
    const loyalty = +(card.loyalty ?? card.card_faces?.[0]?.loyalty ?? 0) || Math.max(2, Math.round(card.cmc ?? 3));
    const abil = [];
    for (const line of t.split("\n")) {
      const mm = /^\s*([+\u2212-]?)(\d+|X):\s*(.*)$/.exec(line);
      if (!mm) continue;
      const n = mm[2] === "X" ? 0 : +mm[2];
      const costL = mm[1] === "+" ? n : mm[1] ? -n : 0;
      const eff = parseEffect(mm[3]), removal = parseRemoval(mm[3]);
      const bounce = /return (up to one )?target (artifact or creature|creature|nonland permanent)[^.]*to (its|their) owner'?s'? hands?/i.test(mm[3]);
      const read = !!(eff.any || removal.length || bounce);
      abil.push({ cost: costL, eff: { ...eff, removal: removal.length ? removal : undefined, bounce }, read });
      if (read) seen++;
    }
    x.pw = { loyalty, abil };
    if (/At the beginning of each opponent's draw step, you draw a card/i.test(t)) (x.pw.oppDrawDraw = true), seen++;
  }
  // creature lands: "{cost}: (Until end of turn,) this land becomes an N/N … creature (with …). It's still a land."
  const ml = /((?:\{[^}]+\})+): (?:Until end of turn, )?(?:this land|it) becomes an? (\d+)\/(\d+) [^.]*?creature(?: with ([^."]+?))?(?: until end of turn)?\. It's still a/i.exec(t);
  if (/\bLand\b/.test(ty) && ml && !/Activate only if/i.test(t)) {
    const kws = (ml[4] ?? "").toLowerCase();
    x.manland = { cost: parseCost(ml[1]), p: +ml[2], t: +ml[3], grant: Object.fromEntries(["flying", "deathtouch", "vigilance", "menace", "trample", "lifelink", "reach"].filter((k) => kws.includes(k)).map((k) => [k, true])) };
    seen++;
  }
  // sacrifice decks: The Sackville-Bagginses' optional sacrifice on entering; Obsessive Pursuit
  if (/When [^.]* enters?, you may sacrifice another creature or artifact\. If you do, draw a card and create a Treasure token/i.test(t)) (x.etbSacDraw = true), seen++;
  if (/at the beginning of your upkeep, you lose 1 life and create a Clue token/i.test(t)) (x.upkeepClue = true), seen++;
  if (/Whenever you attack, put X \+1\/\+1 counters on target attacking creature, where X is the number of permanents you've sacrificed this turn/i.test(t)) (x.pursuit = true), seen++;
  // Equipment: the keywords it gives, cost discounts; Leylines
  const eqh = /Equipped creature (?:gets [+-]\d+\/[+-]\d+ and )?has ([^.(]+)/i.exec(t);
  if (eqh) {
    const k = eqh[1].toLowerCase();
    x.eqGrantKw = Object.fromEntries([["double strike", "doubleStrike"], ["first strike", "firstStrike"], ["trample", "trample"], ["haste", "haste"], ["deathtouch", "deathtouch"], ["lifelink", "lifelink"], ["vigilance", "vigilance"], ["menace", "menace"], ["flying", "flying"], ["indestructible", "indestructible"]].filter(([w]) => k.includes(w)).map(([, f]) => [f, true]));
    if (Object.keys(x.eqGrantKw).length) seen++;
  }
  if (/This ability costs \{1\} less to activate for each color of the creature it targets/i.test(t)) (x.eqPerColor = true), seen++;
  const disc = /Equip abilities you activate that target this creature cost \{(\d+)\} less/i.exec(t);
  if (disc) (x.equipDiscount = +disc[1]), seen++;
  if (/you may pay \{0\} rather than pay the equip cost of the first equip ability you activate each turn/i.test(t)) (x.freeEquip = true), seen++;
  if (/If this card is in your opening hand, you may begin the game with it on the battlefield/i.test(t)) (x.leylineStart = true), seen++;
  // spell-count cost reductions (Eddymurk Crab, Hearth Elemental) and Sunderflock's Elemental discount
  if (/This spell costs \{1\} less to cast for each instant and sorcery card in your graveyard/i.test(t) || /This spell costs \{X\} less to cast, where X is the number of cards in your graveyard that are instant cards, sorcery cards/i.test(t)) (x.costReduce = { kind: "grave" }), seen++;
  if (/This spell costs \{X\} less to cast, where X is the greatest mana value among Elementals you control/i.test(t)) (x.costReduce = { kind: "elemMV" }), seen++;
  if (/When this creature enters, if you cast it, return all non-Elemental creatures to their owners' hands/i.test(t)) (x.sunder = true), seen++;
  const tapN = /When this creature enters, tap up to (one|two|three) target creatures?/i.exec(t);
  if (tapN) (x.etbTap = num(tapN[1])), seen++;
  if (/Affinity for Forests/i.test(t)) (x.costReduce = { kind: "forests" }), seen++;
  if (/You may play lands from your graveyard/i.test(t)) (x.landsFromGrave = true), seen++;
  // fetch lands: crack on entering for a basic (Fabled Passage untaps it with four or more lands; Elven Passage costs 1 life)
  if (/\bLand\b/.test(ty) && /\{T\}, (Pay 1 life, )?Sacrifice this land: Search your library for a basic land card, put it onto the battlefield tapped/i.test(t)) {
    x.fetchCrack = { untap4: /if you control four or more lands, untap that land/i.test(t), life: /Pay 1 life/i.test(t) ? 1 : 0 };
    seen++;
  }
  // Pinnacle Starcage: exile all artifacts and creatures with mana value N or less
  const sc = /exile all artifacts and creatures with mana value (\d+) or less/i.exec(t);
  if (sc) (x.sweepSmall = +sc[1]), seen++;
  // Empower Jace N: loyalty on your Jace token, making one first ([−1]: Surveil 1, [−3]: Draw a card)
  const emp = /Empower Jace (\d+)/i.exec(t);
  if (emp) (x.empower = +emp[1]), seen++;
  // Tiered sweepers (Fire Magic): pick a tier, pay its extra cost
  const tiers = [...t.matchAll(/•\s*[^—\n]+—\s*\{(\d+)\}\s*—[^\n]*?deals (\d+) damage to each creature/gi)].map((mm) => ({ extra: +mm[1], dmg: +mm[2] }));
  if (/(^|\n)Tiered\b/.test(t) && tiers.length) (x.tiers = tiers), seen++;
  // converge X: about three colors in a 3–4 color deck
  if (/Converge/i.test(t) && /where X is the number of colors of mana spent/i.test(t)) (x.converge = 3), seen++;
  // "Its controller loses N life and you gain N life" after removal (Inevitable Defeat)
  const dr = /Its controller loses (\d+) life and you gain \1 life/i.exec(t);
  if (dr) (x.drainOnHit = +dr[1]), seen++;
  // "Choose one —" spells: each bullet is its own mode (700.2); the player picks one and only it happens
  if (/\b(Instant|Sorcery)\b/.test(ty) && /(^|\n)Choose one —/.test(t)) {
    const bullets = t.split("\n").filter((l) => /^\s*•/.test(l)).map((l) => l.replace(/^\s*•\s*(?:[A-Z][\w' ]{0,20} — )?/, ""));
    if (bullets.length >= 2) {
      x.modes = bullets.map((l) => {
        const eff = parseEffect(l), removal = parseRemoval(l);
        return { eff: { ...eff, removal: undefined }, removal: removal.length ? removal : null,
          bounce: /return target (nonland permanent|creature|spell or creature|artifact or creature)[^.]*to (its|their) owner'?s'? hands?/i.test(l),
          counter: /counter target/i.test(l), sacFirst: /You may sacrifice a permanent\. If you do/i.test(l),
          pump: (/Creatures you control get \+(\d+)\/\+(\d+) until end of turn/i.exec(l) ?? []).slice(1).map(Number) };
      });
      seen++;
    }
  }
  // The Vision: "Whenever you cast a noncreature spell, choose one that hasn't been chosen this turn" (a dilemma each time)
  if (/Whenever you cast a noncreature spell, choose one that hasn't been chosen this turn/i.test(t)) {
    x.castModes = ["doubleStrike", "indestructible", "draw"].filter((k) => (k === "doubleStrike" ? /double strike/i : k === "indestructible" ? /indestructible/i : /Draw a card/i).test(t));
    seen += 2;
  }
  // prowess and "whenever you cast a noncreature spell, this creature gets +N/+M"
  const pr = /Whenever you cast a noncreature spell, this creature gets \+(\d+)\/\+(\d+) until end of turn/i.exec(t);
  if (pr) (x.prowess = { p: +pr[1], t: +pr[2] }), seen++;
  else if (kw.includes("prowess") || /(^|\n)Prowess\b/.test(t)) (x.prowess = { p: 1, t: 1 }), seen++;
  // removal that can also hit planeswalkers (Get Lost, Erode, Vraska's Final Mercy …)
  if (/(destroy|exile) target (creature or planeswalker|creature, enchantment, or planeswalker|nonland permanent|permanent)/i.test(t)) x.killPw = true;
  const draw = /draw (a|an|one|two|three|\d+) cards?/i.exec(t);
  if (draw) x.drawN = num(draw[1]);
  return { fields: x, seen };
}

/** Full rules model: duelModel + extras. textSeen is raised for the clauses only the rules layer reads. */
export function rulesModel(card) {
  card = frontFace(card);
  const m = { ...duelModel(card) };
  m.manaCost = parseCost(card.mana_cost ?? card.card_faces?.[0]?.mana_cost);
  const total = m.manaCost.generic + m.manaCost.pips.length;
  if (/(^|\n)Spree\b/.test(card.oracle_text ?? "") && (m.cost ?? 0) > total) m.manaCost = { ...m.manaCost, generic: m.manaCost.generic + (m.cost - total) }; // at least one mode's cost (702.172)
  else if (!m.land && total > 0) m.cost = total; // split/room cards: the face you cast (709.3)
  if (m.land || m.dork || /\{T\}[^:]*: Add /.test(card.oracle_text ?? "")) m.mana = landMana(card);
  const { fields, seen } = rulesExtras(card);
  Object.assign(m, fields);
  if (m.equip && (m.eqGrantKw || m.eqPerColor)) m.equip = { ...m.equip, grant: m.eqGrantKw ?? {}, perColor: !!m.eqPerColor };
  m.colors = (card.mana_cost ?? card.card_faces?.[0]?.mana_cost ?? "").replace(/[^WUBRG]/g, "").split("").filter((c, i, a) => a.indexOf(c) === i).join("");
  if (/\bArtifact\b/.test(typeLine(card))) m.artifact = true;
  if (m.pw) { m.etb = undefined; m.dead = false; m.value = Math.max(m.value ?? 0, m.pw.loyalty + 1); } // abilities, not an enters effect
  if (m.upkeepClue) m.triggers = [...(m.triggers ?? []), { ev: "upkeep", eff: { loseSelf: 1, junk: 1, any: 1 } }];
  if (m.pursuit) m.triggers = [...(m.triggers ?? []), { ev: "attack", eff: { pursuit: true, any: 1 } }];
  if (m.sweepSmall != null) { m.sweep = { kill: "exile", oneSided: false, mvMax: m.sweepSmall, artifacts: true }; m.dead = false; if (!m.spell) m.etb = { ...(m.etb ?? {}), sweepSmall: m.sweepSmall, any: 1 }; }
  if (m.empower) { m.etb = { ...(m.etb ?? {}), empower: m.empower, any: 1 }; m.dead = false; }
  if (m.tiers) { m.sweep = { dmg: m.tiers[0].dmg, oneSided: false }; m.dead = false; }
  if (m.converge) { const X = m.converge; m.etb = { ...(m.etb ?? {}), draw: X, gain: X, dmg: 0, any: 1 }; m.spellRemoval = (m.spellRemoval ?? []).map((r) => (r.kind === "dmg" ? { ...r, n: X } : r)); }
  if (m.sunder || m.etbTap) m.etb = { ...(m.etb ?? {}), sunder: !!m.sunder, etbTap: m.etbTap ?? 0, any: 1 };
  if (m.etbSacDraw) m.etb = { ...(m.etb ?? {}), etbSacDraw: true, any: 1 };
  if (m.killPw && m.spellRemoval?.length) m.spellRemoval = m.spellRemoval.map((r) => (r.kind === "kill" ? { ...r, pw: true } : r));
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
