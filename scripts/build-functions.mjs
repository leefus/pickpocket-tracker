// Build lib/data/card-functions.json: every Standard card's functions, the function groups,
// the per-function curriculum (simplest card first) and the ranked lessons for the sim.
// Run after refresh-pool.mjs or after teaching the sim something:  node scripts/build-functions.mjs
import fs from "fs";
import { functionsOf, groupCards, groupKey, familyKey, primaryOf, broadType, curriculum, lessons, neighbours, FUNCTIONS } from "../lib/functions.mjs";
import { simReads } from "../lib/clauseread.mjs";

const pool = JSON.parse(fs.readFileSync(new URL("../lib/data/standard-pool.json", import.meta.url))).cards;
const meta = JSON.parse(fs.readFileSync(new URL("../lib/meta-2026-12.json", import.meta.url)));
const metaCopies = new Map();
for (const d of meta.decks) for (const l of d.main.split("\n")) { const m = /^(\d+) (.+)$/.exec(l.trim()); if (m) metaCopies.set(m[2], (metaCopies.get(m[2]) ?? 0) + +m[1]); }
const weight = (name) => 1 + 5 * (metaCopies.get(name) ?? metaCopies.get(name.split(" // ")[0]) ?? 0);

const { info, byFunction } = curriculum(pool, simReads);
const groups = groupCards(pool);
const groupOf = new Map(groups.flatMap((g, i) => g.cards.map((n) => [n, i])));
const F = new Map(pool.map((c) => [c.name, functionsOf(c)])), T = new Map(pool.map((c) => [c.name, broadType(c)]));
const cards = pool.map((c) => {
  const x = info.get(c.name);
  return { name: c.name, type: broadType(c), primary: primaryOf(F.get(c.name)), family: familyKey(c, F.get(c.name)), functions: F.get(c.name), group: groupOf.get(c.name), clauses: x.clauses.length, unread: x.unknown, neighbours: neighbours(pool, c, 5, (x) => F.get(x.name), (x) => T.get(x.name)).map((n) => n.name) };
});
const fam = new Map();
for (const c of cards) { if (!fam.has(c.family)) fam.set(c.family, []); fam.get(c.family).push(c.name); }
const families = [...fam].map(([key, names]) => ({ key, type: key.split("|")[0], primary: key.split("|")[1], cards: names.sort(), understood: names.filter((n) => !cards.find((c) => c.name === n).unread.length).length }))
  .sort((a, b) => b.cards.length - a.cards.length);
const understood = cards.filter((c) => !c.unread.length).length;
const out = {
  updated: new Date().toISOString().slice(0, 10),
  summary: { cards: cards.length, families: families.length, groups: groups.length, understood, understoodShare: Math.round((1000 * understood) / cards.length) / 1000 },
  functions: Object.fromEntries(FUNCTIONS.map(([id]) => [id, { ...byFunction[id], order: byFunction[id].order.slice(0, 40) }])),
  lessons: lessons(info, weight, 100),
  families,
  groups: groups.map((g, i) => ({ id: i, ...g })),
  cards,
};
fs.writeFileSync(new URL("../lib/data/card-functions.json", import.meta.url), JSON.stringify(out));
console.log(JSON.stringify(out.summary));
