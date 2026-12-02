import test from "node:test";
import assert from "node:assert/strict";
import {
  addPackageToCart,
  clearPackageCart,
  readPackageCart,
  removePackageFromCart,
  replacePackageInCart,
  PACKAGE_CART_STORAGE_KEY,
} from "./packageCart.js";

function withStorage(run) {
  const values = new Map();
  globalThis.window = {
    localStorage: {
      getItem: (key) => values.get(key) ?? null,
      setItem: (key, value) => values.set(key, value),
    },
    dispatchEvent: () => true,
  };
  try { run(); } finally { delete globalThis.window; }
}

test("cart persists independent subject/package items across reads", () => withStorage(() => {
  const first = addPackageToCart({ packageId: "plan-a", subjectId: 1, currency: "INR" });
  const second = addPackageToCart({ packageId: "plan-b", subjectId: 2, currency: "INR" });
  assert.equal(first.added, true);
  assert.equal(second.added, true);
  assert.equal(readPackageCart().length, 2);
  assert.equal(JSON.parse(window.localStorage.getItem(PACKAGE_CART_STORAGE_KEY)).length, 2);
}));

test("cart rejects duplicate items and mixed currencies", () => withStorage(() => {
  addPackageToCart({ packageId: "plan-a", subjectId: 1, currency: "INR" });
  assert.equal(addPackageToCart({ packageId: "plan-a", subjectId: 1, currency: "INR" }).reason, "duplicate");
  assert.equal(addPackageToCart({ packageId: "plan-b", subjectId: 2, currency: "USD" }).reason, "currency");
  assert.equal(readPackageCart().length, 1);
}));

test("cart removes individual items and clears safely", () => withStorage(() => {
  addPackageToCart({ packageId: "plan-a", subjectId: 1, currency: "INR" });
  addPackageToCart({ packageId: "plan-b", subjectId: 2, currency: "INR" });
  removePackageFromCart("plan-a:1:INR");
  assert.equal(readPackageCart().length, 1);
  clearPackageCart();
  assert.deepEqual(readPackageCart(), []);
}));

test("invalid package references are not persisted", () => withStorage(() => {
  assert.equal(addPackageToCart({ packageId: "", subjectId: "x", currency: "EUR" }).added, false);
  assert.deepEqual(readPackageCart(), []);
}));


test("cart items can be edited without allowing duplicate or mixed-currency replacements", () => withStorage(() => {
  addPackageToCart({ packageId: "plan-a", subjectId: 1, currency: "INR" });
  addPackageToCart({ packageId: "plan-b", subjectId: 2, currency: "INR" });
  const updated = replacePackageInCart("plan-a:1:INR", { packageId: "plan-c", subjectId: 3, currency: "INR" });
  assert.equal(updated.updated, true);
  assert.equal(readPackageCart()[0].key, "plan-c:3:INR");
  assert.equal(replacePackageInCart("plan-c:3:INR", { packageId: "plan-b", subjectId: 2, currency: "INR" }).reason, "duplicate");
  assert.equal(replacePackageInCart("plan-c:3:INR", { packageId: "plan-d", subjectId: 4, currency: "USD" }).reason, "currency");
}));



test("custom class quantity survives local cart reads and edits", () => withStorage(() => {
  const added = addPackageToCart({ packageId: "custom-plan", subjectId: 5, currency: "INR", classCount: 60 });
  assert.equal(added.added, true);
  assert.equal(readPackageCart()[0].classCount, 60);
  const updated = replacePackageInCart("custom-plan:5:INR", {
    packageId: "custom-plan",
    subjectId: 5,
    currency: "INR",
    classCount: 75,
  });
  assert.equal(updated.updated, true);
  assert.equal(readPackageCart()[0].classCount, 75);
}));



test("international currency cart items are accepted and remain single-currency", () => withStorage(() => {
  const added = addPackageToCart({ packageId: "usd-plan", subjectId: 9, currency: "GBP" });
  assert.equal(added.added, true);
  assert.equal(readPackageCart()[0].currency, "GBP");
  const mixed = addPackageToCart({ packageId: "eur-plan", subjectId: 9, currency: "EUR" });
  assert.equal(mixed.added, false);
  assert.equal(mixed.reason, "currency");
}));
