/**
 * Run: `npx tsx --test src/lib/qr-codes/url.test.ts`
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isQrHttpUrl, normalizeQrHttpUrl, safeQrHttpHref } from "./url";

describe("normalizeQrHttpUrl", () => {
  it("prefixes https:// when the scheme is missing", () => {
    assert.equal(normalizeQrHttpUrl("example.com/menu"), "https://example.com/menu");
    assert.equal(normalizeQrHttpUrl("  www.example.com  "), "https://www.example.com");
  });

  it("leaves explicit schemes unchanged", () => {
    assert.equal(normalizeQrHttpUrl("https://pay.example"), "https://pay.example");
    assert.equal(normalizeQrHttpUrl("javascript:alert(1)"), "javascript:alert(1)");
  });
});

describe("isQrHttpUrl", () => {
  it("accepts only http(s) URLs with a host", () => {
    assert.equal(isQrHttpUrl("https://example.com"), true);
    assert.equal(isQrHttpUrl("http://example.com/path"), true);
    assert.equal(isQrHttpUrl("javascript:alert(1)"), false);
    assert.equal(isQrHttpUrl("data:text/html,hi"), false);
    assert.equal(isQrHttpUrl("https://"), false);
  });
});

describe("safeQrHttpHref", () => {
  it("returns a safe href or null", () => {
    assert.equal(safeQrHttpHref("example.com"), "https://example.com");
    assert.equal(safeQrHttpHref("javascript:alert(1)"), null);
    assert.equal(safeQrHttpHref(""), null);
  });
});
