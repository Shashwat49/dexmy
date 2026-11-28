import assert from "node:assert/strict";
import test from "node:test";
import { getSafePostAuthPath } from "./postAuthPath.js";

globalThis.window = { location: { origin: "https://dexmy.test" } };

test("preserves supported local purchase and demo routes including selected subject", () => {
  assert.equal(getSafePostAuthPath("/dashboard/student/book"), "/dashboard/student/book");
  assert.equal(
    getSafePostAuthPath("/checkout/package?package=plan-1&currency=usd&subject=12"),
    "/checkout/package?package=plan-1&currency=USD&subject=12",
  );
  assert.equal(
    getSafePostAuthPath("/checkout/package?package=plan-1&currency=usd&subject=12&cartKey=plan-1%3A12%3AUSD"),
    "/checkout/package?package=plan-1&currency=USD&subject=12&cartKey=plan-1%3A12%3AUSD",
  );
  assert.equal(
    getSafePostAuthPath("/checkout/package?package=plan-1&currency=usd&subject=12&cartKey=evil"),
    "/checkout/package?package=plan-1&currency=USD&subject=12",
  );
  assert.equal(
    getSafePostAuthPath("/checkout/package?package=plan-1&currency=usd&subject=bad"),
    "/checkout/package?package=plan-1&currency=USD",
  );
});

test("rejects external, incomplete, and unrelated redirects", () => {
  assert.equal(getSafePostAuthPath("https://evil.test/"), null);
  assert.equal(getSafePostAuthPath("//evil.test/checkout/package?package=x&currency=USD"), null);
  assert.equal(getSafePostAuthPath("/checkout/package?package=x"), null);
  assert.equal(getSafePostAuthPath("/dashboard/admin"), null);
});


test("allows the exact package-cart route after login or signup", () => {
  assert.equal(getSafePostAuthPath("/checkout/cart"), "/checkout/cart");
  assert.equal(getSafePostAuthPath("/checkout/cart?next=https://evil.test"), null);
});
