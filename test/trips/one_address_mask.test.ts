import { describe, expect, it } from "vitest";
import * as listMask from "../../src/trips/ride/driverPlaceMask.js";
import * as details from "../../src/trips/ride/tripDetails.js";

/**
 * Release 1 integration fix 3: ONE copy of the driver's address mask (driverTripDetails.places.mask). P1c's
 * src/trips/ride/tripDetails.ts is the source; P1b's driverPlaceMask.ts (GET /driver/trips list and the driver's
 * receipt) uses those same functions instead of its copy. The outputs stay byte-equal: P1c's path_driver_mask_p1c
 * and driver_trip_details_p1c and P1b's driver_place_mask tests pass unchanged.
 */
describe("integration fix 3: one address mask", () => {
  it("the list / receipt mask is the trip-details mask itself, not a copy", () => {
    expect(listMask.maskedAddress).toBe(details.maskedAddress);
    expect(listMask.driverPlace).toBe(details.driverPlace);
  });
});
