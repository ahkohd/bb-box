import type { BoxPrice } from "../../core/box-log.ts";
import { PRODUCT } from "../../brand.ts";
import { isTrial, type BoatLimits, type SizeShape } from "./api.ts";

export const BOAT_COST_ESTIMATE = `the list price of each sandbox's size while it runs, by the second. It leaves out what the plan includes, such as its hours and starts, the paid starts, the time a sandbox runs on for its auto-stop after ${PRODUCT} stops it, and template builds, which ${PRODUCT} cannot read. Use on the free trial is not billed.`;

export function boatPrice(shape: SizeShape | null, limits: Pick<BoatLimits, "tier" | "planKey"> | null): BoxPrice {
  if (limits && isTrial(limits)) return { is: "not-billed", bills: "running", why: "boat.dev's free trial" };
  if (!shape) return { is: "unpriced", bills: "running" };
  return { is: "priced", perHour: shape.dollarsPerHour, currency: "USD", bills: "running", rounds: "second" };
}
