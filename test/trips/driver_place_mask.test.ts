import { describe, expect, it } from "vitest";
import { driverPlace, maskTripPlaces, maskedAddress } from "../../src/trips/ride/driverPlaceMask.js";

/**
 * Step 2E: the driver's ended-trip places (GET /driver/trips, the driver's receipt) use P1c's rule
 * (driverTripDetails.places.mask; src/trips/ride/driverPlaceMask.ts is a copy of P1c tripDetails.ts @8ac237d8).
 * The table below is P1c's test table, unchanged (test/trips/driver_trip_details_p1c.test.ts @8ac237d8).
 */
describe("2E driver place mask (P1c's rule)", () => {
  it("maskedAddress: street without the house number + town; country, region and postal code dropped (SE, FR, TN)", () => {
    expect(maskedAddress("Storgatan 12, 151 72 Södertälje, Sverige")).toBe("Storgatan, Södertälje");
    expect(maskedAddress("Stationsvägen 3B, Södertälje")).toBe("Stationsvägen, Södertälje");
    expect(maskedAddress("Drottninggatan 10-12, 111 51 Stockholm, Stockholms län, Sweden")).toBe("Drottninggatan, Stockholm");
    expect(maskedAddress("12 bis Rue de Rivoli, 75001 Paris, France")).toBe("Rue de Rivoli, Paris");
    expect(maskedAddress("Avenue Habib Bourguiba, Tunis, Gouvernorat Tunis, Tunisie")).toBe("Avenue Habib Bourguiba, Tunis");
    expect(maskedAddress("Sergels torg")).toBe("Sergels torg");
    expect(maskedAddress("Arlanda Terminal 5, Sigtuna kommun")).toBe("Arlanda Terminal");
    expect(maskedAddress("Arlanda Terminal 5")).toBe("Arlanda Terminal");
    expect(maskedAddress("")).toBe("");
    // Supervisor a: a number that is part of the street NAME (a date) stays; every house / flat number goes (privacy first).
    expect(maskedAddress("12 Avenue du 8 Mai 1945, 69008 Lyon, France")).toBe("Avenue du 8 Mai 1945, Lyon");
    expect(maskedAddress("3 Rue du 4 Septembre, 75002 Paris")).toBe("Rue du 4 Septembre, Paris");
    expect(maskedAddress("Väg 73, Nynäshamn")).toBe("Väg, Nynäshamn");
    expect(maskedAddress("E4, Södertälje")).toBe("E4, Södertälje");
    expect(maskedAddress("Storgatan 12 lgh 1101, Södertälje")).toBe("Storgatan, Södertälje");
    expect(maskedAddress("Storgatan 12 Södertälje")).toBe("Storgatan Södertälje");
    expect(maskedAddress("Rue de Mars 5, Paris")).toBe("Rue de Mars, Paris");
    // Supervisor 1b-1: any token with a digit goes, except a road code (letters then digits) and the date rule.
    expect(maskedAddress("Rue Victor Hugo N°12, Lyon")).toBe("Rue Victor Hugo, Lyon");
    expect(maskedAddress("Rue Victor Hugo n° 12, Lyon")).toBe("Rue Victor Hugo, Lyon");
    expect(maskedAddress("Storgatan nr12, Södertälje")).toBe("Storgatan, Södertälje");
    expect(maskedAddress("Storgatan nr 12, Södertälje")).toBe("Storgatan, Södertälje");
    expect(maskedAddress("12bis Rue de la Paix, Paris")).toBe("Rue de la Paix, Paris");
    expect(maskedAddress("Storgatan 12:a, Södertälje")).toBe("Storgatan, Södertälje");
    expect(maskedAddress("Storgatan 12A-C, Södertälje")).toBe("Storgatan, Södertälje");
    expect(maskedAddress("Storgatan 5 3tr, Södertälje")).toBe("Storgatan, Södertälje");
    expect(maskedAddress("Storgatan 4:e, Södertälje")).toBe("Storgatan, Södertälje");
    expect(maskedAddress("A6, Évry")).toBe("A6, Évry");
    expect(maskedAddress("N7, Fontainebleau")).toBe("N7, Fontainebleau");
    expect(maskedAddress("Route D906, Sens")).toBe("Route D906, Sens");
    expect(maskedAddress("RN7, Avignon")).toBe("RN7, Avignon");
  });

  it("a place keeps only the masked address and lat/lng at 3 decimals (no airport ids, no other keys)", () => {
    expect(driverPlace({ address: "Storgatan 12, 151 72 Södertälje, Sverige", lat: 59.195678, lng: 17.625444, airportPointId: "ARN-T5", airportLabel: "Terminal 5" }))
      .toEqual({ address: "Storgatan, Södertälje", lat: 59.196, lng: 17.625 });
    expect(driverPlace({ lat: -33.8688197, lng: 151.2092955 })).toEqual({ lat: -33.869, lng: 151.209 });
    expect(driverPlace(null)).toBeNull();
  });

  it("maskTripPlaces: pickup, dropoff, stops and routeChange's places; other keys untouched", () => {
    const place = { address: "Storgatan 12, Södertälje", lat: 59.1956, lng: 17.6254 };
    const out = maskTripPlaces({ tripId: "t", pickup: place, dropoff: place, stops: [place], routeChange: { changeId: "c", dropoff: place, stops: [place] }, fare: { amountMinor: 1 } });
    const masked = { address: "Storgatan, Södertälje", lat: 59.196, lng: 17.625 };
    expect(out).toEqual({ tripId: "t", pickup: masked, dropoff: masked, stops: [masked], routeChange: { changeId: "c", dropoff: masked, stops: [masked] }, fare: { amountMinor: 1 } });
  });
});
