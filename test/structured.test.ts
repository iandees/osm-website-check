import { describe, expect, it } from "vitest";
import { extractStructured } from "../src/shared/structured";
import { parseOpeningHours, specToOpeningHours, schemaTextToOpeningHours, sameWeek } from "../src/shared/hours";

describe("hours", () => {
  it("converts OpeningHoursSpecification and merges day runs", () =>
    expect(
      specToOpeningHours([
        { "@type": "OpeningHoursSpecification", dayOfWeek: ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"], opens: "09:00:00", closes: "17:30:00" },
        { dayOfWeek: "https://schema.org/Saturday", opens: "10:00", closes: "14:00" },
        { dayOfWeek: "Sunday", opens: "00:00", closes: "00:00" },
        { dayOfWeek: "Monday", opens: "10:00", closes: "12:00", validFrom: "2026-12-24", validThrough: "2026-12-24" },
      ]),
    ).toBe("Mo-Fr 09:00-17:30; Sa 10:00-14:00"));
  it("handles split shifts and midnight", () =>
    expect(specToOpeningHours([{ dayOfWeek: ["Friday", "Saturday"], opens: "11:30", closes: "14:00" }, { dayOfWeek: ["Friday", "Saturday"], opens: "18:00", closes: "00:00" }])).toBe(
      "Fr,Sa 11:30-14:00,18:00-24:00",
    ));
  it("detects 24/7", () => expect(specToOpeningHours({ dayOfWeek: ["Mo", "Tu", "We", "Th", "Fr", "Sa", "Su"], opens: "00:00", closes: "23:59" })).toBe("24/7"));
  it("normalizes schema text form", () => expect(schemaTextToOpeningHours(["Mo-Fr 9:00-17:00", "Sa 10:00-14:00"])).toBe("Mo-Fr 09:00-17:00; Sa 10:00-14:00"));
  it("rejects free text", () => expect(schemaTextToOpeningHours(["Monday through Friday, 9am to 5pm"])).toBeNull());
  it("compares semantically", () => {
    const a = parseOpeningHours("Mo-Fr 09:00-17:00; Sa 10:00-14:00; Su off; PH off")!;
    const b = parseOpeningHours("Mo,Tu,We,Th,Fr 09:00-17:00; Sa 10:00 - 14:00")!;
    expect(sameWeek(a, b)).toBe(true);
    expect(sameWeek(a, parseOpeningHours("Mo-Sa 09:00-17:00")!)).toBe(false);
  });
  it("applies later rules over earlier ones and wraps day ranges", () => {
    expect(parseOpeningHours("Mo-Su 08:00-20:00; We off")![2]).toEqual([]);
    expect(parseOpeningHours("Fr-Mo 10:00-18:00")!.map((d) => d.length)).toEqual([1, 0, 0, 0, 1, 1, 1]);
  });
  it("gives up on syntax outside the subset", () => {
    expect(parseOpeningHours("Jan-Mar Mo-Fr 09:00-17:00")).toBeNull();
    expect(parseOpeningHours("sunrise-sunset")).toBeNull();
  });
});

describe("extractStructured", () => {
  it("reads a LocalBusiness from JSON-LD @graph", () => {
    const html = `<html><head><script type="application/ld+json">
      {"@context":"https://schema.org","@graph":[
        {"@type":"WebSite","name":"Site","url":"https://x.be"},
        {"@type":["Restaurant","LocalBusiness"],"name":"Chez Nous","telephone":"+32 2 123 45 67",
         "address":{"@type":"PostalAddress","streetAddress":"Rue de la Loi 16","postalCode":"1000","addressLocality":"Bruxelles","addressCountry":"BE"},
         "geo":{"@type":"GeoCoordinates","latitude":"50.8466","longitude":"4.3703"},
         "openingHoursSpecification":[{"dayOfWeek":["Tuesday","Wednesday","Thursday","Friday","Saturday"],"opens":"12:00","closes":"22:00"}],
         "sameAs":["https://www.facebook.com/cheznous"]}]}
    </script></head><body></body></html>`;
    expect(extractStructured(html)).toEqual({
      candidates: 1,
      place: {
        source: "json-ld", type: "Restaurant,LocalBusiness", name: "Chez Nous", phones: ["+32 2 123 45 67"],
        street: "Rue de la Loi 16", postcode: "1000", locality: "Bruxelles", country: "BE", lat: 50.8466, lon: 4.3703,
        opening_hours: "Tu-Sa 12:00-22:00", same_as: ["https://www.facebook.com/cheznous"], email: undefined,
      },
    });
  });

  it("reads microdata with nested address and meta hours", () => {
    const html = `<div itemscope itemtype="https://schema.org/Bakery">
        <h1 itemprop="name">Bakkerij  <b>Jansen</b></h1>
        <div itemprop="address" itemscope itemtype="https://schema.org/PostalAddress">
          <span itemprop="streetAddress">Kerkstraat 5</span>, <span itemprop="postalCode">2000</span>
          <span itemprop="addressLocality">Antwerpen</span>
        </div>
        <a itemprop="telephone" href="tel:+3231234567">03 123 45 67</a>
        <meta itemprop="openingHours" content="Mo-Fr 07:00-18:00">
        <meta itemprop="openingHours" content="Sa 07:00-13:00">
      </div>`;
    const { place } = extractStructured(html);
    expect(place).toMatchObject({
      source: "microdata", type: "Bakery", name: "Bakkerij Jansen", street: "Kerkstraat 5", postcode: "2000",
      locality: "Antwerpen", opening_hours: "Mo-Fr 07:00-18:00; Sa 07:00-13:00",
    });
    // <a itemprop> takes href per the microdata spec; the tel: prefix is dropped
    expect(place!.phones).toEqual(["+3231234567"]);
  });

  it("flags pages listing several places", () => {
    const store = (pc: string) => `{"@type":"Store","address":{"postalCode":"${pc}"}}`;
    const html = `<script type="application/ld+json">[${store("1000")},${store("2000")},${store("3000")}]</script>`;
    expect(extractStructured(html).candidates).toBe(3);
  });

  it("decodes HTML entities inside JSON-LD", () =>
    expect(extractStructured(`<script type="application/ld+json">{"@type":"Restaurant","name":"Hardee&#x27;s &amp; Co","telephone":"1"}</script>`).place?.name).toBe("Hardee's & Co"));

  it("survives broken JSON-LD and returns nothing for plain pages", () => {
    expect(extractStructured(`<script type="application/ld+json">{oops</script><p>hi</p>`)).toEqual({ place: null, candidates: 0 });
  });

  it("ignores site-level types with no place data", () =>
    expect(extractStructured(`<script type="application/ld+json">{"@type":"Organization","name":"X","logo":"x.png"}</script>`).place).toBeNull());
});
