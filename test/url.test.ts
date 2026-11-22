import { describe, expect, it } from "vitest";
import { analyzeValue, isUrlKey } from "../src/shared/url";
import { parseOplLine } from "../src/shared/opl";
import { spamReason, parkingReasonFromBody, isParkingNameserver, extractMetaRefresh, extractTitle } from "../src/worker/detect";

const one = (v: string) => analyzeValue(v)[0];

describe("isUrlKey", () => {
  it.each(["website", "contact:website", "brand:website", "website:menu", "url", "operator:website"])("accepts %s", (k) =>
    expect(isUrlKey(k)).toBe(true));
  it.each(["source:website", "website:check_date", "note:website", "name", "image", "was:website"])("rejects %s", (k) =>
    expect(isUrlKey(k)).toBe(false));
});

describe("analyzeValue", () => {
  it("accepts a normal URL", () => expect(one("https://example.com")).toMatchObject({ url: "https://example.com/", issues: [] }));
  it("adds a scheme", () => expect(one("www.example.com/foo")).toMatchObject({ url: "http://www.example.com/foo", issues: ["missing_scheme"] }));
  it("handles host:port without scheme", () => expect(one("example.com:8080")).toMatchObject({ url: "http://example.com:8080/", issues: ["missing_scheme"] }));
  it("flags emails", () => expect(one("info@example.com")).toMatchObject({ url: null, issues: ["email"] }));
  it("flags mailto", () => expect(one("mailto:info@example.com")).toMatchObject({ url: null, issues: ["email"] }));
  it("flags mangled schemes", () => {
    expect(one("http//example.com").issues).toContain("bad_scheme");
    expect(one("https:/example.com").issues).toContain("bad_scheme");
    expect(one("htp://example.com").issues).toContain("bad_scheme");
  });
  it("does not mistake hosts starting with http for mangled schemes", () =>
    expect(one("httpbin.org").url).toBe("http://httpbin.org/"));
  it("flags bad hosts", () => {
    expect(one("http://intranet").issues).toContain("invalid_host");
    expect(one("http://foo.notarealtld").issues).toContain("invalid_host");
  });
  it("flags IPs", () => expect(one("http://192.168.1.1/").issues).toContain("ip_host"));
  it("splits multiple values", () => {
    const parts = analyzeValue("https://a.com;https://b.org");
    expect(parts.map((p) => p.url)).toEqual(["https://a.com/", "https://b.org/"]);
    expect(parts[0].issues).toContain("multiple_values");
  });
  it("flags whitespace but still checks", () => expect(one(" https://example.com ")).toMatchObject({ url: "https://example.com/", issues: ["whitespace"] }));
  it("notes social media", () => expect(one("https://www.facebook.com/foo").issues).toContain("social_media"));
  it("accepts private suffixes", () => expect(one("https://foo.github.io").url).toBe("https://foo.github.io/"));
  it("accepts IDNs", () => expect(one("https://bücher.de").url).toBe("https://xn--bcher-kva.de/"));
});

describe("parseOplLine", () => {
  it("parses a node with escaped tags", () => {
    const o = parseOplLine("n123 Tname=Caf%e9%%20%Bar,website=https://x.com/a%2c%b x-71.5 y42.25")!;
    expect(o).toEqual({ type: "node", id: 123, tags: { name: "Café Bar", website: "https://x.com/a,b" }, lon: -71.5, lat: 42.25 });
  });
  it("computes a way center from inline locations", () => {
    const o = parseOplLine("w9 Twebsite=a.com Nn1x0y0,n2x2y4")!;
    expect(o).toMatchObject({ type: "way", id: 9, lon: 1, lat: 2 });
  });
  it("parses relation members", () =>
    expect(parseOplLine("r5 Turl=x Mw1@outer,n2@,r3@sub%20%area")).toMatchObject({
      type: "relation",
      lon: null,
      members: [{ type: "way", ref: 1 }, { type: "node", ref: 2 }, { type: "relation", ref: 3 }],
    }));
});

describe("detect", () => {
  it("spots slot spam", () =>
    expect(spamReason("<title>SLOT GACOR Hari Ini | Situs Slot88 Resmi</title><p>Link slot gacor maxwin</p>")).toBe(
      "spam:slot gacor x2, situs slot/judi/togel x1, slot 88/777/online x1, maxwin x1",
    ));
  it("needs two distinct patterns", () =>
    expect(spamReason("<title>Tri-City Curling Club</title><p>Book a slot online. Book a slot online!</p>")).toBeNull());
  it("ignores spam words in scripts and attributes", () =>
    expect(spamReason(`<meta name="keywords" content="slot gacor, togel"><script>var a="togel maxwin"</script><p>Pizza</p>`)).toBeNull());
  it("accepts one pattern after an off-site redirect", () => {
    const page = "<title>Daftar Togel Resmi</title><p>Login</p>";
    expect(spamReason(page)).toBeNull();
    expect(spamReason(page, undefined, true)).toBe("spam:togel x1 (after an off-site redirect)");
  });
  it("doesn't flag lenders", () => expect(spamReason("<title>Payday Loans & Cash Advances | Check `n Go</title>")).toBeNull());
  it("spots parking pages", () =>
    expect(parkingReasonFromBody("<h1>This domain is for sale!</h1>")).toBe(`for_sale_text:"This domain is for sale"`));
  it("spots for-sale titles", () => {
    expect(parkingReasonFromBody("<title>weggywinery.com is for sale</title>")).toBe(`for_sale_text:"weggywinery.com is for sale"`);
    expect(parkingReasonFromBody("<title>This website is for sale!</title>")).toMatch(/^for_sale_text/);
  });
  it("ignores for-sale text hidden in scripts", () =>
    expect(parkingReasonFromBody(`<script>var t="buy this domain"</script><p>Welcome to our bakery</p>`)).toBeNull());
  it("matches parking NS", () => {
    expect(isParkingNameserver("ns1.sedoparking.com.")).toBe(true);
    expect(isParkingNameserver("ns1.notsedoparking.com")).toBe(false);
  });
  it("extracts meta refresh", () =>
    expect(extractMetaRefresh(`<meta http-equiv="refresh" content="0; url=https://x.com/a?b=1&amp;c=2">`)).toBe("https://x.com/a?b=1&c=2"));
  it("extracts title", () => expect(extractTitle("<title>\n Foo &amp; Bar </title>")).toBe("Foo & Bar"));
});
