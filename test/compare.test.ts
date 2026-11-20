import { describe, expect, it } from "vitest";
import { compareWithOsm, formatPhone } from "../src/shared/compare";

const site = {
  source: "json-ld" as const, type: "Restaurant", phones: ["02 123 45 67"], street: "Rue de la Loi 16", postcode: "1000",
  locality: "Bruxelles", lat: 50.8466, lon: 4.3703, opening_hours: "Tu-Sa 12:00-22:00", candidates: 1,
};

describe("compareWithOsm", () => {
  it("suggests missing phone (formatted) and opening hours", () => {
    const c = compareWithOsm("website", {}, 50.8467, 4.3702, site, "BE")!;
    expect(c.findings).toEqual(["phone_missing", "opening_hours_missing"]);
    expect(c.suggest).toEqual({ phone: "+32 2 123 45 67", opening_hours: "Tu-Sa 12:00-22:00" });
    expect(c.site_distance_m).toBeLessThan(20);
  });
  it("matches phones across formats and hours semantically", () => {
    const c = compareWithOsm("website", { phone: "+32 2 123 4567", opening_hours: "Tu,We,Th,Fr,Sa 12:00-22:00", "addr:postcode": "1000", "addr:housenumber": "16" }, 50.8466, 4.3703, site, "BE")!;
    expect(c.findings).toEqual([]);
  });
  it("reports differences", () => {
    const c = compareWithOsm("website", { phone: "+32 2 999 99 99", opening_hours: "Mo-Fr 09:00-17:00", "addr:postcode": "1040", "addr:housenumber": "18" }, 50.8466, 4.3703, site, "BE")!;
    expect(c.findings).toEqual(["phone_differs", "opening_hours_differ", "postcode_differs", "housenumber_differs"]);
  });
  it("doesn't compare when the site's location is far away (HQ / other branch)", () => {
    const c = compareWithOsm("website", {}, 51.2, 4.4, site, "BE")!;
    expect(c.findings).toEqual(["site_location_far"]);
    expect(c.suggest).toEqual({});
  });
  it("doesn't compare pages listing several places", () =>
    expect(compareWithOsm("website", {}, 50.8, 4.3, { ...site, candidates: 4 }, "BE")!.findings).toEqual(["multiple_places"]));
  it("ignores brand/operator websites", () => expect(compareWithOsm("brand:website", {}, 50.8, 4.3, site, "BE")).toBeNull());
  it("skips hours it can't parse instead of calling them different", () =>
    expect(compareWithOsm("website", { opening_hours: "Jan-Mar Mo 10:00-12:00" }, 50.8466, 4.3703, { ...site, phones: undefined }, "BE")!.findings).toEqual([]));
});

describe("housenumber matching", () => {
  const hn = (osm: string, street: string) =>
    compareWithOsm("website", { "addr:housenumber": osm }, null, null, { source: "json-ld", type: "Store", street, candidates: 1 }, "US")!.findings;
  it("ignores a direction letter after the number", () => expect(hn("261", "261 N DuPont Hwy Suite 2")).toEqual([]));
  it("matches letter suffixes", () => expect(hn("5A", "Kerkstraat 5a")).toEqual([]));
  it("accepts any part of a multi-number", () => expect(hn("48;50", "Tentoonstellingslaan 50")).toEqual([]));
  it("still flags real differences", () => expect(hn("317", "Tentoonstellingslaan 48")).toEqual(["housenumber_differs"]));
});

describe("phone matching", () => {
  it("matches national and international forms", () =>
    expect(compareWithOsm("website", { phone: "+32 2 123 4567" }, null, null, { ...site, opening_hours: undefined }, "BE")!.findings).toEqual([]));
  it("matches when one side's format is unparseable", () =>
    expect(compareWithOsm("website", { phone: "ext. 21234567" }, null, null, { ...site, phones: ["tel 0021234567"], opening_hours: undefined }, null)!.findings).toEqual([]));
});

describe("formatPhone", () => {
  it("formats US numbers", () => expect(formatPhone("(302) 378-7778", "US")).toBe("+1 302 378 7778"));
  it("leaves unparseable values alone", () => expect(formatPhone("call us", "US")).toBe("call us"));
});
