import { describe, expect, it } from "vitest";
import { riverListingState } from "../../../river-bridge/river-listing-service";

const pinned = {
  location: { lat: 14.45, lng: 121.02, address: "1 Test St, Paranaque" },
};

describe("riverListingState (List on River Mobile switch)", () => {
  it("lists a station with a map pin and address by default (River Partner ON at registration)", () => {
    expect(riverListingState(pinned)).toEqual({ listed: true, canList: true, missing: [] });
  });

  it("stays off when the owner explicitly turned River Partner off", () => {
    expect(riverListingState({ ...pinned, riverMobile: { listed: false } }).listed).toBe(false);
  });

  it("reports listed only when the flag is on and the pin is present", () => {
    expect(riverListingState({ ...pinned, riverMobile: { listed: true, geohash: "wdw" } }).listed).toBe(true);
    expect(riverListingState({ riverMobile: { listed: true } }).listed).toBe(false);
  });

  it("explains what is missing instead of listing", () => {
    expect(riverListingState({}).missing).toEqual(["map_pin", "address"]);
    expect(riverListingState({ location: { lat: 0, lng: 0, address: "x" } }).missing).toEqual(["map_pin"]);
  });
});
