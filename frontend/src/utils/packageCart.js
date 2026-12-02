const STORAGE_KEY = "dexmy.package-cart.v1";
const CURRENCIES = new Set(["INR", "USD", "GBP", "EUR"]);

function storage() {
  try { return typeof window !== "undefined" ? window.localStorage : null; }
  catch { return null; }
}

function normalizeItem(item) {
  const packageId = String(item?.packageId || "").trim();
  const subjectId = String(item?.subjectId || "").trim();
  const currency = String(item?.currency || "").toUpperCase();
  if (!packageId || !/^\d+$/.test(subjectId) || !CURRENCIES.has(currency)) return null;
  return {
    key: `${packageId}:${subjectId}:${currency}`,
    packageId,
    subjectId,
    currency,
    classCount: Number.isInteger(Number(item?.classCount)) && Number(item.classCount) >= 25
      ? Math.min(500, Number(item.classCount))
      : null,
    addedAt: Number.isFinite(Number(item?.addedAt)) ? Number(item.addedAt) : Date.now(),
  };
}

export function readPackageCart() {
  const target = storage();
  if (!target) return [];
  try {
    const parsed = JSON.parse(target.getItem(STORAGE_KEY) || "[]");
    if (!Array.isArray(parsed)) return [];
    const normalized = parsed.map(normalizeItem).filter(Boolean);
    const currency = normalized[0]?.currency;
    const seen = new Set();
    return normalized.filter((item) => {
      if (item.currency !== currency || seen.has(item.key)) return false;
      seen.add(item.key);
      return true;
    }).slice(0, 30);
  } catch {
    return [];
  }
}

function publish(cart) {
  const target = storage();
  if (target) {
    try { target.setItem(STORAGE_KEY, JSON.stringify(cart)); } catch { /* storage may be full or blocked */ }
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event("dexmy:package-cart-change"));
  }
  return cart;
}

export function addPackageToCart(item) {
  const normalized = normalizeItem(item);
  if (!normalized) return { added: false, reason: "invalid", cart: readPackageCart() };
  const cart = readPackageCart();
  if (cart.length && cart[0].currency !== normalized.currency) {
    return { added: false, reason: "currency", cart };
  }
  if (cart.some((entry) => entry.key === normalized.key)) {
    return { added: false, reason: "duplicate", cart };
  }
  if (cart.length >= 30) return { added: false, reason: "limit", cart };
  return { added: true, reason: null, cart: publish([...cart, normalized]) };
}

export function replacePackageInCart(oldKey, item) {
  const normalized = normalizeItem(item);
  const cart = readPackageCart();
  if (!normalized) return { updated: false, reason: "invalid", cart };
  const index = cart.findIndex((entry) => entry.key === oldKey);
  if (index < 0) return { updated: false, reason: "missing", cart };
  if (normalized.currency !== cart[index].currency) return { updated: false, reason: "currency", cart };
  if (cart.some((entry, entryIndex) => entryIndex !== index && entry.key === normalized.key)) {
    return { updated: false, reason: "duplicate", cart };
  }
  const next = [...cart];
  next[index] = normalized;
  return { updated: true, reason: null, cart: publish(next) };
}

export function removePackageFromCart(key) {
  return publish(readPackageCart().filter((item) => item.key !== key));
}

export function clearPackageCart() {
  return publish([]);
}

export function subscribePackageCart(callback) {
  if (typeof window === "undefined") return () => {};
  window.addEventListener("storage", callback);
  window.addEventListener("dexmy:package-cart-change", callback);
  return () => {
    window.removeEventListener("storage", callback);
    window.removeEventListener("dexmy:package-cart-change", callback);
  };
}

export const PACKAGE_CART_STORAGE_KEY = STORAGE_KEY;
