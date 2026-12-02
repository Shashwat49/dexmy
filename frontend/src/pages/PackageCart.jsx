import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import SEO from "../components/SEO";
import { useAuth } from "../context/AuthContext";
import { getPackages } from "../api/packages";
import { getSubjects } from "../api/subjects";
import { addPackageToCart, readPackageCart, removePackageFromCart, replacePackageInCart, subscribePackageCart } from "../utils/packageCart";
import { mergePackageCart, replacePackageCart } from "../api/packageCart";

const formatMoney = (value, currency) => new Intl.NumberFormat(undefined, {
  style: "currency", currency, maximumFractionDigits: 2,
}).format(value);

export default function PackageCart() {
  const navigate = useNavigate();
  const { user } = useAuth();
  const [cart, setCart] = useState(readPackageCart);
  const [packages, setPackages] = useState([]);
  const [subjects, setSubjects] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [accountCartReady, setAccountCartReady] = useState(false);
  const [syncConflict, setSyncConflict] = useState(false);
  const lastSyncedCartRef = useRef("");

  useEffect(() => subscribePackageCart(() => setCart(readPackageCart())), []);

  // First merge guest/device selections with the account cart after login.
  useEffect(() => {
    lastSyncedCartRef.current = "";
    setAccountCartReady(false);
    if (!user || !["student", "parent"].includes(user.role)) return;
    let active = true;
    const localItems = readPackageCart().map((item) => ({
      package_plan_id: item.packageId,
      selected_subject_id: Number(item.subjectId),
      class_count: item.classCount || null,
      currency: item.currency,
    }));
    mergePackageCart(localItems)
      .then((serverCart) => {
        if (!active) return;
        for (const item of serverCart.items || []) {
          addPackageToCart({
            packageId: item.package_plan_id,
            subjectId: String(item.subject_id),
            currency: item.currency,
            classCount: item.class_count,
          });
        }
        if (active) {
          setCart(readPackageCart());
          setAccountCartReady(true);
        }
      })
      .catch((err) => {
        if (!active) return;
        setSyncConflict(err?.response?.status === 409);
        setNotice(err?.response?.data?.detail || "Your device cart could not be synced to your account. Your local cart is still available.");
      });
    return () => { active = false; };
  }, [user?.id, user?.role]);

  // Thereafter, mirror additions, edits, and removals to the account cart.
  useEffect(() => {
    if (!accountCartReady || !user || !["student", "parent"].includes(user.role)) return;
    const items = cart.map((item) => ({
      package_plan_id: item.packageId,
      selected_subject_id: Number(item.subjectId),
      class_count: item.classCount || null,
      currency: item.currency,
    }));
    const syncKey = JSON.stringify(items);
    if (lastSyncedCartRef.current === syncKey) return;
    let active = true;
    lastSyncedCartRef.current = syncKey;
    replacePackageCart(items).catch((err) => {
      if (!active) return;
      lastSyncedCartRef.current = "";
      setNotice(err?.response?.data?.detail || "Your account cart could not be updated. Your local cart is still available.");
    });
    return () => { active = false; };
  }, [cart, accountCartReady, user?.id, user?.role]);

  useEffect(() => {
    let active = true;
    Promise.all([getPackages(), getSubjects()])
      .then(([packageData, subjectData]) => {
        if (!active) return;
        setPackages(Array.isArray(packageData) ? packageData : []);
        setSubjects(Array.isArray(subjectData) ? subjectData : []);
      })
      .catch(() => { if (active) setError("We couldn't refresh the catalogue. Your saved cart is safe; retry to validate current prices."); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, []);

  const lines = useMemo(() => cart.map((item) => {
    const pkg = packages.find((entry) => String(entry.id) === item.packageId && String(entry.currency).toUpperCase() === item.currency);
    const subject = subjects.find((entry) => String(entry.id) === item.subjectId);
    const associated = pkg?.subject_ids ?? pkg?.subjects?.map((entry) => entry.id) ?? [];
    const eligible = Boolean(pkg?.is_active && subject && (!associated.length || associated.some((id) => String(id) === item.subjectId)));
    const classes = eligible ? Number(item.classCount || pkg.class_count) : 0;
    const subtotal = eligible ? Number(pkg.price) * classes : 0;
    const discountPercent = eligible ? Number(pkg.discount_percent ?? 25) : 0;
    const savings = eligible ? Math.round(subtotal * discountPercent) / 100 : 0;
    const payable = eligible ? Math.max(0, subtotal - savings) : 0;
    return { ...item, pkg, subject, eligible, subtotal, savings, payable, discountPercent, classes };
  }), [cart, packages, subjects]);

  const currency = cart[0]?.currency;
  const alternatives = useMemo(() => packages
    .filter((pkg) => pkg.is_active && String(pkg.currency).toUpperCase() === currency)
    .flatMap((pkg) => subjects
      .filter((subject) => {
        const associated = pkg.subject_ids ?? pkg.subjects?.map((entry) => entry.id) ?? [];
        return !associated.length || associated.some((id) => String(id) === String(subject.id));
      })
      .map((subject) => ({
        packageId: String(pkg.id),
        subjectId: String(subject.id),
        packageName: pkg.name,
        subjectName: subject.name,
        currency,
        classCount: Number(pkg.class_count),
        isCustom: Boolean(pkg.is_custom),
      }))), [packages, subjects, currency]);
  const validLines = lines.filter((line) => line.eligible);
  const invalidCount = lines.length - validLines.length;
  const originalTotal = validLines.reduce((sum, line) => sum + line.subtotal, 0);
  const totalSavings = validLines.reduce((sum, line) => sum + line.savings, 0);
  const total = validLines.reduce((sum, line) => sum + line.payable, 0);
  const totalClasses = validLines.reduce((sum, line) => sum + line.classes, 0);

  const checkoutLine = (line) => {
    const path = `/checkout/package?package=${encodeURIComponent(line.packageId)}&currency=${line.currency}&subject=${encodeURIComponent(line.subjectId)}&classCount=${line.classes}&cartKey=${encodeURIComponent(line.key)}`;
    if (!user) navigate(`/login?next=${encodeURIComponent(path)}`);
    else navigate(path);
  };

  return (
    <div className="min-h-screen bg-void text-chalk">
      <SEO title="Your package cart | Dexmy" description="Review your selected Dexmy learning packages." path="/checkout/cart" />
      <header className="border-b border-chalk-faint px-5 py-5 sm:px-6">
        <div className="mx-auto flex max-w-5xl items-center justify-between gap-4">
          <Link to="/" aria-label="Dexmy home"><img src="/dexmy-logo-bg-removed.png" alt="Dexmy" className="h-9 w-auto object-contain" /></Link>
          <Link to="/packages" className="text-sm font-semibold text-brand-gold underline underline-offset-4">Continue browsing</Link>
        </div>
      </header>
      <main className="mx-auto max-w-5xl px-5 py-9 sm:px-6 sm:py-12">
        <div className="mb-8"><p className="text-xs font-semibold uppercase tracking-widest text-brand-red">Your selection</p><h1 className="mt-2 text-3xl font-semibold sm:text-4xl">Package cart</h1><p className="mt-2 text-sm text-chalk-muted">Review your selected subjects and packages. Prices are refreshed from Dexmy's current catalogue.</p></div>
        {notice && <div role="status" className="mb-4 rounded-xl border border-brand-gold/30 bg-brand-gold/10 p-3 text-sm text-brand-gold"><p>{notice}</p>{syncConflict && <button type="button" onClick={async () => {
          const items = readPackageCart().map((item) => ({
            package_plan_id: item.packageId,
            selected_subject_id: Number(item.subjectId),
            class_count: item.classCount || null,
            currency: item.currency,
          }));
          try {
            await replacePackageCart(items);
            lastSyncedCartRef.current = JSON.stringify(items);
            setAccountCartReady(true);
            setSyncConflict(false);
            setNotice("Your saved account cart has been replaced with the selections on this device.");
          } catch (err) {
            setNotice(err?.response?.data?.detail || "Unable to replace the saved account cart.");
          }
        }} className="mt-2 font-semibold underline underline-offset-2">Replace saved account cart with this device's cart</button>}</div>}
        {error && <div role="alert" className="mb-5 rounded-xl border border-red-400/30 bg-red-500/10 p-4 text-sm text-red-300">{error} <button type="button" onClick={() => window.location.reload()} className="ml-2 underline">Retry</button></div>}
        {loading ? <p role="status" className="rounded-xl border border-chalk-faint bg-panel p-6 text-sm text-chalk-muted">Validating saved cart…</p> : cart.length === 0 ? (
          <section className="rounded-2xl border border-chalk-faint bg-panel p-10 text-center"><h2 className="text-xl font-semibold">Your cart is empty</h2><p className="mt-2 text-sm text-chalk-muted">Browse the catalogue and add packages for the subjects you want to learn.</p><Link to="/packages" className="mt-5 inline-flex rounded-xl bg-brand-red px-5 py-3 text-sm font-semibold">Explore packages</Link></section>
        ) : (
          <div className="grid gap-6 lg:grid-cols-[1fr_320px]">
            <section className="space-y-4" aria-label="Cart items">
              {lines.map((line) => <article key={line.key} className="rounded-2xl border border-chalk-faint bg-panel p-5 sm:p-6">
                <div className="flex flex-wrap items-start justify-between gap-4">
                  <div><p className="text-xs font-semibold uppercase tracking-wider text-brand-gold">{line.subject?.name || "Subject unavailable"}</p><h2 className="mt-1 text-lg font-semibold">{line.pkg?.name || "Package unavailable"}</h2><p className="mt-1 text-sm text-chalk-muted">{line.eligible ? `${line.classes} classes · ${formatMoney(Number(line.pkg.price) * (1 - line.discountPercent / 100), line.currency)} per class after ${line.discountPercent}% discount` : "This package is no longer available for the selected subject/currency."}</p></div>
                  <button type="button" onClick={() => removePackageFromCart(line.key)} className="text-sm font-semibold text-red-300 underline underline-offset-4">Remove</button>
                </div>
                <label className="mt-4 block text-xs font-medium text-chalk-muted">
                  Change package or subject
                  <select
                    value={`${line.packageId}|${line.subjectId}`}
                    onChange={(event) => {
                      const [packageId, subjectId] = event.target.value.split("|");
                      const option = alternatives.find((entry) => entry.packageId === packageId && entry.subjectId === subjectId);
                      const result = replacePackageInCart(line.key, { packageId, subjectId, currency: line.currency, classCount: option?.classCount });
                      if (result.updated) setNotice("Cart item updated using the current catalogue.");
                      else setNotice(result.reason === "duplicate" ? "That package and subject are already in your cart." : "This cart item could not be changed.");
                    }}
                    className="mt-1.5 w-full rounded-lg border border-chalk-faint bg-panel-2 px-3 py-2.5 text-sm text-chalk"
                  >
                    {!alternatives.some((option) => option.packageId === line.packageId && option.subjectId === line.subjectId) && <option value={`${line.packageId}|${line.subjectId}`} disabled>Current selection unavailable</option>}
                    {alternatives.map((option) => <option key={`${option.packageId}|${option.subjectId}`} value={`${option.packageId}|${option.subjectId}`}>{option.subjectName} · {option.packageName}</option>)}
                  </select>
                </label>
                {line.eligible && line.pkg.is_custom && <label className="mt-4 block text-xs font-medium text-chalk-muted">
                  Number of classes ({line.pkg.custom_min_classes || 25}–{line.pkg.custom_max_classes || 500})
                  <input
                    type="number"
                    min={line.pkg.custom_min_classes || 25}
                    max={line.pkg.custom_max_classes || 500}
                    step="1"
                    value={line.classes}
                    onChange={(event) => {
                      const nextCount = Number(event.target.value);
                      if (!Number.isInteger(nextCount) || nextCount < (line.pkg.custom_min_classes || 25) || nextCount > (line.pkg.custom_max_classes || 500)) return;
                      const result = replacePackageInCart(line.key, { packageId: line.packageId, subjectId: line.subjectId, currency: line.currency, classCount: nextCount });
                      if (result.updated) setNotice("Custom package quantity updated.");
                    }}
                    className="mt-1.5 w-full rounded-lg border border-chalk-faint bg-panel-2 px-3 py-2.5 text-sm text-chalk"
                  />
                </label>}
                {line.eligible && <div className="mt-4 space-y-2 border-t border-chalk-faint pt-4 text-sm">
                  <div className="flex justify-between gap-3 text-chalk-muted"><span>Original price</span><span>{formatMoney(line.subtotal, line.currency)}</span></div>
                  <div className="flex justify-between gap-3 text-brand-gold"><span>{line.discountPercent}% discount</span><span>−{formatMoney(line.savings, line.currency)}</span></div>
                  <div className="flex justify-between gap-3"><span className="font-semibold">Package total</span><strong className="text-lg">{formatMoney(line.payable, line.currency)}</strong></div>
                </div>}
                {line.eligible && <button type="button" onClick={() => checkoutLine(line)} className="mt-4 rounded-lg border border-chalk-faint px-4 py-2 text-sm font-semibold text-brand-gold hover:border-brand-gold">Checkout this package</button>}
              </article>)}
            </section>
            <aside className="h-fit rounded-2xl border border-chalk-faint bg-panel p-5 sm:p-6">
              <h2 className="text-lg font-semibold">Order summary</h2>
              <dl className="mt-5 space-y-3 text-sm">
                <div className="flex justify-between gap-3"><dt className="text-chalk-muted">Valid packages</dt><dd className="font-semibold">{validLines.length}</dd></div>
                <div className="flex justify-between gap-3"><dt className="text-chalk-muted">Total classes</dt><dd className="font-semibold">{totalClasses}</dd></div>
                <div className="flex justify-between gap-3"><dt className="text-chalk-muted">Currency</dt><dd className="font-semibold">{currency || "—"}</dd></div>
                <div className="flex justify-between gap-3"><dt className="text-chalk-muted">Original total</dt><dd className="font-semibold">{currency ? formatMoney(originalTotal, currency) : "—"}</dd></div>
                <div className="flex justify-between gap-3 text-brand-gold"><dt>Package savings</dt><dd className="font-semibold">−{currency ? formatMoney(totalSavings, currency) : "—"}</dd></div>
                <div className="flex justify-between gap-3 border-t border-chalk-faint pt-4"><dt className="text-chalk-muted">Payable total</dt><dd className="text-lg font-bold">{currency ? formatMoney(total, currency) : "—"}</dd></div>
                {invalidCount > 0 && <p className="text-xs text-red-300">{invalidCount} item(s) need to be removed or reselected before checkout.</p>}
              </dl>
              {validLines.length > 1 ? <button type="button" onClick={() => {
                const path = "/checkout/cart/order";
                if (!user) navigate(`/login?next=${encodeURIComponent(path)}`);
                else navigate(path);
              }} disabled={invalidCount > 0} className="mt-5 w-full rounded-xl bg-brand-red px-4 py-3 text-sm font-semibold disabled:cursor-not-allowed disabled:opacity-50">Pay for all packages together</button>
                : validLines.length === 1 ? <button type="button" onClick={() => checkoutLine(validLines[0])} className="mt-5 w-full rounded-xl bg-brand-red px-4 py-3 text-sm font-semibold">Proceed to checkout</button>
                  : <button type="button" disabled className="mt-5 w-full cursor-not-allowed rounded-xl bg-panel-2 px-4 py-3 text-sm font-semibold text-chalk-muted">Resolve unavailable items</button>}
              <p className="mt-3 text-xs leading-5 text-chalk-muted">The 25% package discount is calculated again by Dexmy's backend at checkout. No tax is added unless separately stated on your invoice.</p>
            </aside>
          </div>
        )}
      </main>
    </div>
  );
}
