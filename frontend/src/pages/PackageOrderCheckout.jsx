import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import SEO from "../components/SEO";
import { useAuth } from "../context/AuthContext";
import { getPackages } from "../api/packages";
import { getSubjects } from "../api/subjects";
import { getLinkedStudents } from "../api/parents";
import { createPackageOrder, verifyPackageOrderRazorpay, getPackageOrderStatus, getPackageOrderInvoice } from "../api/packageOrders";
import { readPackageCart, removePackageFromCart } from "../utils/packageCart";
import { replacePackageCart } from "../api/packageCart";

const loadScript = (src, id) => new Promise((resolve) => {
  if (document.getElementById(id)) return resolve(true);
  const script = document.createElement("script");
  script.id = id;
  script.src = src;
  script.onload = () => resolve(true);
  script.onerror = () => resolve(false);
  document.body.appendChild(script);
});

const money = (amount, currency) => new Intl.NumberFormat(undefined, {
  style: "currency", currency, maximumFractionDigits: 2,
}).format(amount);

export default function PackageOrderCheckout() {
  const navigate = useNavigate();
  const { user } = useAuth();
  const stripeMountRef = useRef(null);
  const stripeRef = useRef(null);
  const elementsRef = useRef(null);
  const idempotencyKeyRef = useRef(null);
  const [cart, setCart] = useState(readPackageCart);
  const [packages, setPackages] = useState([]);
  const [subjects, setSubjects] = useState([]);
  const [children, setChildren] = useState([]);
  const [studentId, setStudentId] = useState("");
  const [loading, setLoading] = useState(true);
  const [processing, setProcessing] = useState(false);
  const [error, setError] = useState("");
  const [stripeReady, setStripeReady] = useState(false);
  const [order, setOrder] = useState(null);
  const [success, setSuccess] = useState(false);

  const currency = cart[0]?.currency;
  const lines = useMemo(() => cart.map((item) => {
    const pkg = packages.find((p) => String(p.id) === item.packageId && String(p.currency).toUpperCase() === item.currency);
    const subject = subjects.find((s) => String(s.id) === item.subjectId);
    const eligible = Boolean(pkg?.is_active && subject);
    const classCount = Number(item.classCount || pkg?.class_count || 0);
    const original = eligible ? Number(pkg.price) * classCount : 0;
    return { ...item, pkg, subject, eligible, classCount, original };
  }), [cart, packages, subjects]);
  const validLines = lines.filter((line) => line.eligible);
  const invalidCount = lines.length - validLines.length;
  const originalTotal = validLines.reduce((sum, line) => sum + line.original, 0);
  const discountPercent = Number(validLines[0]?.pkg?.discount_percent ?? 25);
  const estimatedTotal = validLines.reduce((sum, line) => sum + line.original * (1 - Number(line.pkg.discount_percent ?? discountPercent) / 100), 0);

  useEffect(() => {
    let active = true;
    Promise.all([getPackages(), getSubjects(), user?.role === "parent" ? getLinkedStudents() : Promise.resolve([])])
      .then(([packageData, subjectData, linked]) => {
        if (!active) return;
        setPackages(Array.isArray(packageData) ? packageData : []);
        setSubjects(Array.isArray(subjectData) ? subjectData : []);
        setChildren(Array.isArray(linked) ? linked : []);
        if (user?.role === "student") setStudentId(String(user.id));
        if (user?.role === "parent" && linked?.length === 1) setStudentId(String(linked[0].id));
      })
      .catch(() => { if (active) setError("Unable to validate your cart. Please return to the cart and retry."); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [user?.id, user?.role]);

  useEffect(() => () => {
    try { elementsRef.current?.getElement("payment")?.destroy(); } catch {}
  }, []);

  const clearPurchasedCart = async () => {
    cart.forEach((item) => removePackageFromCart(item.key));
    try { await replacePackageCart([]); } catch { /* Local purchase remains confirmed; account cart sync retries on next visit. */ }
  };

  const verifyOrderStatus = async (orderId, attempts = 8) => {
    for (let i = 0; i < attempts; i += 1) {
      try {
        const result = await getPackageOrderStatus(orderId);
        if (result.status === "paid" && result.activated_packages === result.package_count) {
          await clearPurchasedCart();
          setSuccess(true);
          setProcessing(false);
          return true;
        }
        if (result.status === "failed") throw new Error("The payment failed. You can return to your cart and try again.");
      } catch (err) {
        if (err?.message?.includes("payment failed")) throw err;
      }
      if (i < attempts - 1) await new Promise((resolve) => setTimeout(resolve, 1500));
    }
    setError("Payment has been submitted, but Dexmy is still confirming all packages. Please do not pay again; use the status check shortly.");
    setProcessing(false);
    return false;
  };

  const handleCheckout = async () => {
    if (!user) {
      navigate(`/login?next=${encodeURIComponent("/checkout/cart/order")}`);
      return;
    }
    const resolvedStudent = user.role === "student" ? user.id : studentId;
    if (!resolvedStudent) {
      setError("Please select the student who will receive these packages.");
      return;
    }
    if (validLines.length < 2 || invalidCount) {
      setError("Please make sure at least two valid packages are in your cart.");
      return;
    }
    setProcessing(true);
    setError("");
    try {
      const provider = currency === "USD" ? "stripe" : "razorpay";
      const checkout = await createPackageOrder({
        items: validLines.map((line) => ({
          package_plan_id: line.packageId,
          selected_subject_id: Number(line.subjectId),
          class_count: line.classCount,
        })),
        currency,
        provider,
        idempotency_key: idempotencyKeyRef.current || (idempotencyKeyRef.current = crypto.randomUUID()),
        student_id: user.role === "parent" ? resolvedStudent : undefined,
      });
      setOrder(checkout);
      if (provider === "razorpay") {
        const loaded = await loadScript("https://checkout.razorpay.com/v1/checkout.js", "razorpay-checkout-sdk");
        if (!loaded) throw new Error("Razorpay checkout could not be loaded. Please check your connection.");
        const razorpay = new window.Razorpay({
          key: checkout.razorpay_key_id,
          amount: checkout.razorpay_amount,
          currency: checkout.currency,
          name: "Dexmy",
          description: `${checkout.item_count} learning packages`,
          order_id: checkout.razorpay_order_id,
          prefill: { name: user.full_name || "", email: user.email || "", contact: user.phone || "" },
          handler: async (response) => {
            try {
              const verified = await verifyPackageOrderRazorpay(checkout.order_id, response);
              if (verified.status === "confirmed" || verified.status === "already_confirmed") {
                await clearPurchasedCart();
                setSuccess(true);
              } else setError("Dexmy could not confirm the payment. Please check the order status.");
            } catch (err) {
              setError(err?.response?.data?.detail || "Payment verification failed. Please do not retry payment until its status is checked.");
            } finally { setProcessing(false); }
          },
          modal: { ondismiss: () => { setProcessing(false); setError("Payment window closed. No payment was confirmed."); } },
        });
        razorpay.on("payment.failed", (event) => {
          setError(event?.error?.description || "Payment failed.");
          setProcessing(false);
        });
        razorpay.open();
      } else {
        const loaded = await loadScript("https://js.stripe.com/v3/", "stripe-js-sdk");
        if (!loaded || !window.Stripe) throw new Error("Stripe checkout could not be loaded.");
        const stripe = window.Stripe(checkout.stripe_publishable_key);
        const elements = stripe.elements({ clientSecret: checkout.stripe_client_secret, appearance: { theme: "night" } });
        const paymentElement = elements.create("payment");
        if (!stripeMountRef.current) throw new Error("Payment form could not be mounted.");
        stripeMountRef.current.innerHTML = "";
        paymentElement.mount(stripeMountRef.current);
        stripeRef.current = stripe;
        elementsRef.current = elements;
        setStripeReady(true);
        setProcessing(false);
      }
    } catch (err) {
      setError(err?.response?.data?.detail || err.message || "Unable to start consolidated checkout.");
      setProcessing(false);
    }
  };

  const downloadInvoice = async () => {
    if (!order?.order_id) return;
    try {
      const blob = await getPackageOrderInvoice(order.order_id);
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = `dexmy-invoice-order-${order.order_id}.pdf`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      setError(err?.response?.data?.detail || "Unable to download the consolidated invoice.");
    }
  };

  const confirmStripe = async () => {
    if (!stripeRef.current || !elementsRef.current || !order) return;
    setProcessing(true);
    setError("");
    try {
      const { error: stripeError, paymentIntent } = await stripeRef.current.confirmPayment({
        elements: elementsRef.current,
        redirect: "if_required",
      });
      if (stripeError) throw new Error(stripeError.message || "Stripe payment failed.");
      if (paymentIntent?.status === "succeeded" || paymentIntent?.status === "processing") {
        await verifyOrderStatus(order.order_id);
      } else throw new Error("Stripe has not confirmed the payment yet.");
    } catch (err) {
      setError(err.message || "Unable to confirm payment.");
      setProcessing(false);
    }
  };

  if (loading) return <Page><p>Loading your cart…</p></Page>;
  if (!cart.length || !currency) return <Page><div className="mx-auto max-w-xl text-center"><h1 className="text-2xl font-semibold">Your cart is empty</h1><Link to="/packages" className="mt-5 inline-flex rounded-xl bg-brand-red px-5 py-3 font-semibold">Browse packages</Link></div></Page>;
  if (success) return <Page><div className="mx-auto mt-20 max-w-xl text-center"><h1 className="text-3xl font-semibold">Payment successful!</h1><p className="mt-4 text-chalk-muted">All packages in this order have been activated. Your consolidated invoice is ready to download.</p><button type="button" onClick={downloadInvoice} className="mt-6 inline-flex rounded-xl border border-brand-gold px-6 py-3 font-semibold text-brand-gold">Download consolidated invoice</button><p className="mt-3 text-xs text-chalk-muted">Purchase email delivery will be enabled after the sender is verified and the production email worker is activated.</p><Link to="/dashboard" className="mt-5 inline-flex rounded-xl bg-brand-red px-6 py-3 font-semibold">Go to dashboard</Link></div></Page>;

  return (
    <Page>
      <SEO title="Consolidated checkout | Dexmy" description="Pay once for all selected Dexmy learning packages." path="/checkout/cart/order" />
      <div className="mx-auto max-w-2xl">
        <Link to="/checkout/cart" className="text-sm text-chalk-muted">← Back to cart</Link>
        <h1 className="mt-4 text-3xl font-semibold">One payment for your packages</h1>
        <p className="mt-2 text-sm text-chalk-muted">All selected packages will be activated together after the payment is verified.</p>
        {error && <div role="alert" className="mt-5 rounded-xl border border-red-500/30 bg-red-500/10 p-4 text-sm text-red-300">{error}</div>}
        {order && !success && <button type="button" onClick={() => verifyOrderStatus(order.order_id, 4)} disabled={processing} className="mt-3 text-sm font-semibold text-brand-gold underline disabled:opacity-50">Recheck payment and package activation status</button>}
        {user?.role === "parent" && <label className="mt-6 block text-sm font-semibold">Purchase for
          <select value={studentId} onChange={(e) => setStudentId(e.target.value)} disabled={processing || stripeReady} className="mt-2 w-full rounded-xl border border-chalk-faint bg-panel px-3 py-3">
            <option value="">Select a linked child</option>{children.map((child) => <option key={child.id} value={child.id}>{child.full_name} — {child.email}</option>)}
          </select>
        </label>}
        <div className="mt-6 rounded-2xl border border-chalk-faint bg-panel p-5">
          {lines.map((line) => <div key={line.key} className="flex justify-between gap-4 border-b border-chalk-faint py-3 text-sm"><div><p className="font-semibold">{line.pkg?.name || "Unavailable package"}</p><p className="text-chalk-muted">{line.subject?.name || "Unavailable subject"} · {line.classCount} classes</p></div><span>{line.eligible ? money(line.original * (1 - Number(line.pkg.discount_percent ?? 25) / 100), currency) : "Unavailable"}</span></div>)}
          <div className="mt-4 flex justify-between text-sm"><span className="text-chalk-muted">Original total</span><span>{money(originalTotal, currency)}</span></div>
          <div className="mt-2 flex justify-between text-sm text-brand-gold"><span>Estimated package discount</span><span>−{money(originalTotal - estimatedTotal, currency)}</span></div>
          <div className="mt-3 flex justify-between border-t border-chalk-faint pt-3 font-semibold"><span>Estimated total payable</span><span>{money(estimatedTotal, currency)}</span></div>
          {invalidCount > 0 && <p className="mt-3 text-sm text-red-300">{invalidCount} item(s) are unavailable. Return to your cart to remove or replace them.</p>}
          <div className="mt-5 rounded-xl border border-amber-400/30 bg-amber-400/10 p-4 text-sm text-chalk-muted"><p className="font-semibold text-chalk">No refunds applicable</p><p className="mt-1">Package payments are non-refundable. Please review our <Link to="/privacy" className="text-brand-gold underline">Privacy Policy</Link> before proceeding.</p></div>
          {stripeReady ? <><div ref={stripeMountRef} className="mt-5 rounded-xl border border-chalk-faint bg-panel-2 p-4" /><button type="button" onClick={confirmStripe} disabled={processing} className="mt-4 w-full rounded-xl bg-brand-red px-4 py-3 font-semibold disabled:opacity-50">{processing ? "Processing…" : "Pay securely with Stripe"}</button></>
            : <button type="button" onClick={handleCheckout} disabled={processing || invalidCount > 0 || validLines.length < 2 || (user?.role === "parent" && !studentId)} className="mt-5 w-full rounded-xl bg-brand-red px-4 py-3 font-semibold disabled:opacity-50">{processing ? "Preparing secure checkout…" : "Pay for all packages"}</button>}
        </div>
      </div>
    </Page>
  );
}

function Page({ children }) {
  return <div className="min-h-screen bg-void px-6 py-10 text-chalk">{children}</div>;
}
