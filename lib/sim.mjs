/**
 * Which simulator the app uses. Default: the rules engine (lib/rules), which plays by the Comprehensive
 * Rules with priority, the stack, instant-speed responses, counterspells and fogs. Set SIM_ENGINE=classic
 * to fall back to the original sorcery-speed sim (lib/duel.mjs). Same API either way.
 */
import * as classic from "./duel.mjs";
import * as rules from "./rules/index.mjs";

export const ENGINE = (process.env.SIM_ENGINE ?? "rules") === "classic" ? "classic" : "rules";
const R = ENGINE === "rules";
export const buildDuelDeck = R ? rules.buildRulesDeck : classic.buildDuelDeck;
export const matchup = R ? rules.matchupRules : classic.matchup;
export const coverage = R ? rules.rulesCoverage : classic.coverage;
export const pairedWin = classic.pairedWin;
