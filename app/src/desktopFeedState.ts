import { classifySchedule, hourStart } from "./hourlySummary";
import type { Chain } from "./model";
import type { Period } from "./period";

/** A short/filtered list is not proof of no orders. Use all categories from a
 * successfully loaded card. Ambiguous dates, unplaced/current results and
 * manual orders stay with the ordinary work board. Do not invent a schedule. */
export function noOrdersForPeriod(chains: Chain[], period: Period | null, zone: string): boolean {
  const firstHour = period ? hourStart(period.start, zone) : null;
  return chains.every(chain => chain.elements.length > 0 && chain.elements.every(revision => {
    if (revision.rawStart && revision.start === null) return false;
    if (revision.rawEnd && (revision.end === null || revision.endSource !== "endDate" ||
      (revision.start !== null && revision.end < revision.start))) return false;
    if (revision.results.some(mark => !period || mark.at === null || (mark.at >= period.start && mark.at < period.end))) return false;
    if (classifySchedule(revision) === "INACTIVE") return true;
    if (!period || firstHour === null || revision.start === null) return false;
    // These are explicit interval bounds, not absence of a task in today's selected hour.
    return hourStart(revision.start, zone) >= period.end || (revision.end !== null && revision.end <= firstHour);
  }));
}
