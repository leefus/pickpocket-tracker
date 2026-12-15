/**
 * The meta decks the duel sim plays against: the current top 5 (see lib/meta-2026-12.json for the source and
 * date), named as in the match log's Opponent options. Card data is bundled. The 2026-10 fixtures stay for the tests.
 */
import meta from "./meta-2026-12.json" with { type: "json" };
import metaCards from "./meta-2026-12-cards.json" with { type: "json" };
import oldCards from "./fixtures-meta-cards.json" with { type: "json" };
import izzetCards from "./fixtures-izzet-cards.json" with { type: "json" };

export const META_UPDATED = meta.updated;
export const META_SOURCE = meta.source;
export const META_DECKS = meta.decks.map(({ key, name, main }) => ({ key, name, main }));
const seen = new Set(metaCards.map((c) => c.name));
export const META_CARDS = [...metaCards, ...[...oldCards, ...izzetCards].filter((c) => !seen.has(c.name))];

import { parseList } from "./decklist.mjs";
const listKey = (main) => parseList(main).cards.map((c) => `${c.qty} ${c.name}`).sort().join("|");
const KEYS = new Set(META_DECKS.map((m) => listKey(m.main)));
const NAMES = new Set(META_DECKS.map((m) => m.name));
/** Is this tracker deck just a copy of a meta deck? A bundled list, or a reference deck added for benchmarking (Notes start "META REFERENCE DECK"). */
export const isMetaCopy = (deck) => NAMES.has(deck.name) || KEYS.has(listKey(deck.main ?? "")) || /^META REFERENCE DECK/.test(deck.notes ?? "");
