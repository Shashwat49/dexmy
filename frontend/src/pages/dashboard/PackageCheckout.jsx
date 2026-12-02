import { Link, useSearchParams, useNavigate } from "react-router-dom";
import { useEffect, useRef, useState } from "react";
import { getPackages } from "../../api/packages";
import { getSubjects } from "../../api/subjects";
import { createPackageCheckout, verifyRazorpayPackagePayment, getPackagePaymentStatus } from "../../api/packagePayments";
import { getLinkedStudents } from "../../api/parents";
import { buildPackageCheckoutPayload } from "../../utils/packageCheckoutPayload";
import { useAuth } from "../../context/AuthContext";
import { buildSchedulingWhatsAppUrl } from "../../utils/whatsappScheduling";
import { readPackageCart, removePackageFromCart } from "../../utils/packageCart";
import { replacePackageCart } from "../../api/packageCart";

const loadScript = (src, id) => new Promise((resolve) => {
  if (id && document.getElementById(id)) return resolve(true);
  const script = document.createElement("script");
  if (id) script.id = id;
  script.src = src;
  script.onload = () => resolve(true);
  script.onerror = () => resolve(false);
  document.body.appendChild(script);
});

const assertCheckoutTotal = (checkoutData, pkg) => {
  const original = Number(pkg.price) * Number(pkg.class_count);
  const discountPercent = Number(pkg.discount_percent ?? 25);
  const discount = Math.round(original * discountPercent) / 100;
  const payable = original - discount;
  const matches = (actual, expected) => Number.isFinite(Number(actual)) && Math.abs(Number(actual) - expected) <= 0.009;
  if (
    !matches(checkoutData.original_amount, original)
    || !matches(checkoutData.discount_amount, discount)
    || !matches(checkoutData.discount_percent, discountPercent)
    || !matches(checkoutData.amount, payable)
  ) {
    throw new Error("Package pricing changed since this page loaded. Refresh the page to review the current total before paying.");
  }
};

export default function PackageCheckout() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const { user } = useAuth();
  const stripeMountRef = useRef(null);
  const stripeRef = useRef(null);
  const elementsRef = useRef(null);

  const [pkg, setPkg] = useState(null);
  const [selectedSubjectName, setSelectedSubjectName] = useState("");
  const [packagePaymentId, setPackagePaymentId] = useState("");
  const [children, setChildren] = useState([]);
  const [selectedStudentId, setSelectedStudentId] = useState("");
  const [loading, setLoading] = useState(true);
  const [processing, setProcessing] = useState(false);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState(false);
  const [stripeReady, setStripeReady] = useState(false);
  const [stripePaymentId, setStripePaymentId] = useState("");
  const [activationPending, setActivationPending] = useState(false);

  const currency = (params.get("currency") || "INR").toUpperCase();
  const id = params.get("package");
  const selectedSubjectId = params.get("subject");
  const cartKey = params.get("cartKey");
  const requestedClassCount = params.get("classCount");

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [packages, subjectData] = await Promise.all([getPackages(), getSubjects().catch(() => [])]);
        if (!cancelled) {
          const selectedPackage = packages.find((x) => String(x.id) === id && String(x.currency).toUpperCase() === currency);
          if (selectedPackage) {
            const quantity = requestedClassCount ? Number(requestedClassCount) : Number(selectedPackage.class_count);
            const validQuantity = Number.isInteger(quantity)
              && (selectedPackage.is_custom
                ? quantity >= Number(selectedPackage.custom_min_classes || 25) && quantity <= Number(selectedPackage.custom_max_classes || 500)
                : quantity === Number(selectedPackage.class_count));
            setPkg(validQuantity ? { ...selectedPackage, class_count: quantity } : null);
          } else {
            setPkg(null);
          }
          const selectedSubject = (Array.isArray(subjectData) ? subjectData : []).find((subject) => String(subject.id) === String(selectedSubjectId));
          setSelectedSubjectName(selectedSubject?.name || "");
        }
        if (user?.role === "parent") {
          const linked = await getLinkedStudents();
          if (!cancelled) {
            setChildren(linked || []);
            if (linked?.length === 1) setSelectedStudentId(String(linked[0].id));
          }
        }
      } catch {
        if (!cancelled) setError("Failed to load checkout details.");
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [id, currency, requestedClassCount, user?.role]);

  useEffect(() => {
    if (!success || !cartKey) return;
    removePackageFromCart(cartKey);
    const remainingItems = readPackageCart().map((item) => ({
      package_plan_id: item.packageId,
      selected_subject_id: Number(item.subjectId),
      class_count: item.classCount || null,
      currency: item.currency,
    }));
    replacePackageCart(remainingItems).catch(() => {
      // The successful payment remains successful; the next cart visit can retry sync.
    });
  }, [success, cartKey]);

  useEffect(() => () => {
    if (elementsRef.current) {
      try { elementsRef.current.getElement("payment")?.destroy(); } catch {}
    }
  }, []);

  const resolveStudentId = () => {
    if (user?.role === "student") return user.id;
    if (user?.role === "parent") return selectedStudentId || null;
    return null;
  };

  const beginRazorpay = async (studentId) => {
    const loaded = await loadScript("https://checkout.razorpay.com/v1/checkout.js", "razorpay-checkout-sdk");
    if (!loaded) throw new Error("Razorpay SDK failed to load. Please check your connection.");

    const checkoutData = await createPackageCheckout(buildPackageCheckoutPayload({
      packagePlanId: pkg.id,
      provider: "razorpay",
      idempotencyKey: crypto.randomUUID(),
      studentId,
      currency,
      selectedSubjectId,
      classCount: pkg.class_count,
    }));

    assertCheckoutTotal(checkoutData, pkg);
    setPackagePaymentId(checkoutData.payment_id);

    const options = {
      key: checkoutData.razorpay_key_id,
      amount: checkoutData.razorpay_amount,
      currency: checkoutData.currency,
      name: "Dexmy",
      description: `Payment for ${pkg.name}`,
      order_id: checkoutData.razorpay_order_id,
      handler: async (response) => {
        try {
          const result = await verifyRazorpayPackagePayment({
            payment_id: checkoutData.payment_id,
            razorpay_order_id: response.razorpay_order_id,
            razorpay_payment_id: response.razorpay_payment_id,
            razorpay_signature: response.razorpay_signature,
          });
          if (result.status === "confirmed" || result.status === "already_confirmed") setSuccess(true);
          else setError("Payment verification failed on the server.");
        } catch (err) {
          setError(err?.response?.data?.detail || "Payment verification failed.");
        } finally {
          setProcessing(false);
        }
      },
      prefill: {
        name: user.full_name || "",
        email: user.email || "",
        contact: user.phone || "",
      },
      // Razorpay Standard Checkout reports user dismissal through modal.ondismiss.
      // The "modal.closed" event is not a supported Checkout event.
      modal: {
        ondismiss: () => {
          setProcessing(false);
          setError("Payment window closed. No payment was completed. You can try again.");
        },
      },
    };

    const paymentObject = new window.Razorpay(options);
    paymentObject.on("payment.failed", (response) => {
      setError(response?.error?.description || "Payment failed.");
      setProcessing(false);
    });
    paymentObject.open();
  };

  const beginStripe = async (studentId) => {
    const loaded = await loadScript("https://js.stripe.com/v3/", "stripe-js-sdk");
    if (!loaded) throw new Error("Stripe SDK failed to load. Please check your connection.");
    if (!window.Stripe) throw new Error("Stripe SDK is unavailable.");

    const checkoutData = await createPackageCheckout(buildPackageCheckoutPayload({
      packagePlanId: pkg.id,
      provider: "stripe",
      idempotencyKey: crypto.randomUUID(),
      studentId,
      currency,
      selectedSubjectId,
      classCount: pkg.class_count,
    }));

    assertCheckoutTotal(checkoutData, pkg);
    if (!checkoutData.stripe_client_secret || !checkoutData.stripe_publishable_key) {
      throw new Error("Stripe checkout could not be initialized.");
    }

    setStripePaymentId(checkoutData.payment_id);
    setPackagePaymentId(checkoutData.payment_id);
    const stripe = window.Stripe(checkoutData.stripe_publishable_key);
    const elements = stripe.elements({
      clientSecret: checkoutData.stripe_client_secret,
      appearance: { theme: "night" },
    });
    const paymentElement = elements.create("payment");
    if (!stripeMountRef.current) throw new Error("Stripe payment form could not be mounted.");
    stripeMountRef.current.innerHTML = "";
    paymentElement.mount(stripeMountRef.current);

    stripeRef.current = stripe;
    elementsRef.current = elements;
    setStripeReady(true);
    setProcessing(false);
  };

  const checkStripeActivation = async (attempts = 1) => {
    if (!stripePaymentId) return false;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      try {
        const status = await getPackagePaymentStatus(stripePaymentId);
        if (status.status === "paid" && status.package_active) {
          setActivationPending(false);
          setSuccess(true);
          return true;
        }
        if (status.status === "failed") {
          setActivationPending(false);
          setError("Stripe could not complete the payment. Please try again.");
          return false;
        }
      } catch {
        // The webhook may still be processing; retry briefly before showing a pending state.
      }
      if (attempt < attempts - 1) await new Promise((resolve) => setTimeout(resolve, 1500));
    }
    setActivationPending(true);
    setError("Stripe has accepted the payment, but Dexmy is still confirming package activation. Please recheck in a moment; do not pay again.");
    return false;
  };

  const confirmStripe = async () => {
    if (!stripeRef.current || !elementsRef.current) return;
    setProcessing(true);
    setError("");
    try {
      const { error: stripeError, paymentIntent } = await stripeRef.current.confirmPayment({
        elements: elementsRef.current,
        redirect: "if_required",
      });
      if (stripeError) {
        setError(stripeError.message || "Stripe payment failed.");
        return;
      }
      if (paymentIntent?.status === "succeeded" || paymentIntent?.status === "processing") {
        await checkStripeActivation(8);
      } else {
        setError("Stripe payment is not yet confirmed. Please check your payment status.");
      }
    } catch (err) {
      setError(err?.message || "Unable to confirm the payment status.");
    } finally {
      setProcessing(false);
    }
  };

  const handlePayment = async () => {
    if (!user) {
      const subjectQuery = selectedSubjectId ? `&subject=${encodeURIComponent(selectedSubjectId)}` : "";
      const cartKeyQuery = cartKey ? `&cartKey=${encodeURIComponent(cartKey)}` : "";
      navigate(`/login?next=${encodeURIComponent(`/checkout/package?package=${pkg.id}&currency=${currency}&classCount=${pkg.class_count}${subjectQuery}${cartKeyQuery}`)}`);
      return;
    }
    const studentId = resolveStudentId();
    if (!studentId) {
      setError("Select a child before continuing.");
      return;
    }

    setProcessing(true);
    setError("");
    try {
      if (currency === "USD") await beginStripe(studentId);
      else await beginRazorpay(studentId);
    } catch (err) {
      setError(err?.response?.data?.detail || err.message || "Failed to initiate checkout.");
      setProcessing(false);
    }
  };

  if (loading) return <Page><p className="text-chalk-muted">Loading checkout…</p></Page>;
  if (!pkg) return <Page><h1 className="text-2xl font-semibold">Package not found</h1><Link className="mt-5 inline-block text-brand-red" to="/packages">Back to packages</Link></Page>;

  if (success) {
    const purchasedStudent = user?.role === "parent"
      ? children.find((child) => String(child.id) === String(selectedStudentId))
      : user;
    const recipient = purchasedStudent?.full_name || "the student";
    const schedulingUrl = packagePaymentId ? buildSchedulingWhatsAppUrl([{
      id: packagePaymentId,
      payment_id: packagePaymentId,
      package_name: pkg.name,
      student_name: recipient,
      student_email: purchasedStudent?.email || "",
      selected_subject_name: selectedSubjectName || "Not specified",
      total_classes: pkg.class_count,
      classes_scheduled_total: 0,
    }]) : null;
    const learningPackagesPath = user?.role === "parent"
      ? "/dashboard/parent/packages"
      : "/dashboard/student/my-learning-packages";
    return (
      <Page>
        <div className="max-w-xl mx-auto text-center mt-20">
          <div className="mx-auto w-16 h-16 bg-green-500/20 text-green-400 rounded-full flex items-center justify-center mb-6">
            <svg className="w-8 h-8" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" /></svg>
          </div>
          <h1 className="text-3xl font-semibold">Payment Successful!</h1>
          <p className="mt-4 text-chalk-muted">The {pkg.class_count}-class package has been activated for {recipient}.</p>
          <section className="mt-7 rounded-2xl border border-brand-gold/40 bg-brand-gold/10 p-5 text-left">
            <p className="text-xs font-semibold uppercase tracking-widest text-brand-gold">Welcome to Dexmy</p>
            <h2 className="mt-1 text-lg font-semibold">Your next step: schedule your classes</h2>
            <p className="mt-2 text-sm leading-6 text-chalk-muted">You can message the Dexmy team with your package and student details. Your dashboard will keep this reminder visible until all purchased classes have been scheduled.</p>
            {schedulingUrl && <a href={schedulingUrl} target="_blank" rel="noopener noreferrer" className="mt-4 inline-flex rounded-xl bg-[#25D366] px-4 py-3 text-sm font-bold text-[#082b16] hover:brightness-105">Send message to Dexmy</a>}
            <p className="mt-2 text-xs text-chalk-muted">WhatsApp opens with a prepared message. You still need to press Send; opening WhatsApp does not notify Dexmy.</p>
          </section>
          <div className="mt-7 flex flex-col justify-center gap-3 sm:flex-row">
            <Link to={learningPackagesPath} className="inline-flex justify-center rounded-xl bg-brand-red px-6 py-3 font-semibold">View My Learning Packages</Link>
            <Link to="/dashboard" className="inline-flex justify-center rounded-xl border border-chalk-faint bg-panel px-6 py-3 font-semibold">Go to Dashboard</Link>
          </div>
        </div>
      </Page>
    );
  }

  const originalTotal = Number(pkg.price) * Number(pkg.class_count);
  const discountPercent = Number(pkg.discount_percent ?? 25);
  const discountAmount = Math.round(originalTotal * discountPercent) / 100;
  const total = originalTotal - discountAmount;
  const symbol = ({ INR: "₹", USD: "$", GBP: "£", EUR: "€" })[currency] || currency;
  const isParent = user?.role === "parent";
  const isStripe = currency === "USD";

  return (
    <Page>
      <div className="max-w-xl mx-auto">
        <Link to={selectedSubjectId ? `/packages?subject=${encodeURIComponent(selectedSubjectId)}&currency=${currency}` : "/packages"} className="text-sm text-chalk-muted">← Packages</Link>
        <h1 className="mt-4 text-3xl font-semibold">Checkout</h1>
        {error && <div className="mt-6 rounded-xl bg-red-500/10 border border-red-500/20 text-red-400 px-4 py-3 text-sm">{error}</div>}
        {activationPending && <button type="button" onClick={() => checkStripeActivation(1)} disabled={processing} className="mt-3 text-sm font-semibold text-brand-gold underline disabled:opacity-50">Recheck package activation</button>}

        {isParent && (
          <div className="mt-6 rounded-2xl border border-chalk-faint bg-panel p-5">
            <label className="block text-sm font-semibold">Purchase package for</label>
            <select
              value={selectedStudentId}
              onChange={(e) => setSelectedStudentId(e.target.value)}
              className="mt-3 w-full rounded-xl border border-chalk-faint bg-panel-2 px-3.5 py-3 text-sm text-chalk"
              disabled={processing || stripeReady}
            >
              <option value="">Select a linked child</option>
              {children.map((child) => <option key={child.id} value={child.id}>{child.full_name} — {child.email}</option>)}
            </select>
            {children.length === 0 && <p className="mt-2 text-sm text-chalk-muted">No linked children found. Link a child from your parent dashboard first.</p>}
          </div>
        )}

        <div className="mt-7 rounded-2xl border border-chalk-faint bg-panel p-6">
          <div className="flex justify-between gap-5">
            <div><h2 className="font-semibold">{pkg.name}</h2><p className="mt-1 text-sm text-chalk-muted">{pkg.class_count} classes</p></div>
            <div className="text-right"><p className="text-sm text-chalk-muted line-through">{symbol}{originalTotal.toFixed(2)}</p><p className="text-xl font-semibold">{symbol}{total.toFixed(2)}</p><p className="mt-1 text-xs text-chalk-muted">{symbol}{(Number(pkg.price) * (1 - discountPercent / 100)).toFixed(2)} per class after discount</p></div>
          </div>
          <div className="my-6 border-t border-chalk-faint" />
          <div className="flex justify-between"><span className="text-chalk-muted">Original package price</span><strong>{symbol}{originalTotal.toFixed(2)}</strong></div>
          <div className="mt-2 flex justify-between text-brand-gold"><span>{discountPercent}% package discount</span><strong>−{symbol}{discountAmount.toFixed(2)}</strong></div>
          <div className="mt-3 flex justify-between border-t border-chalk-faint pt-3"><span className="font-semibold">Total payable</span><strong className="text-lg">{symbol}{total.toFixed(2)}</strong></div>

          <div className="mt-5 rounded-xl border border-amber-400/30 bg-amber-400/10 p-4 text-sm leading-6 text-chalk-muted" role="note">
            <p className="font-semibold text-chalk">No refunds applicable</p>
            <p className="mt-1">All package payments are final and non-refundable. Refunds are not applicable, except where a refund or other remedy is mandatorily required under applicable law. Please review our <Link to="/privacy" className="font-semibold text-brand-gold underline underline-offset-2">Privacy Policy</Link> before proceeding.</p>
          </div>

          {isStripe && stripeReady ? (
            <>
              <div ref={stripeMountRef} className="mt-6 rounded-xl border border-chalk-faint bg-panel-2 p-4" />
              <button onClick={confirmStripe} disabled={processing} className="mt-5 w-full rounded-xl bg-brand-red px-4 py-3 font-semibold disabled:opacity-50">
                {processing ? "Processing..." : "Pay securely with Stripe"}
              </button>
            </>
          ) : (
            <button onClick={handlePayment} disabled={processing || (isParent && !selectedStudentId)} className="mt-6 w-full rounded-xl bg-brand-red px-4 py-3 font-semibold disabled:opacity-50 disabled:cursor-not-allowed">
              {processing ? "Processing..." : user ? (isStripe ? "Continue to secure payment" : "Continue to payment") : "Login to continue"}
            </button>
          )}
        </div>
      </div>
    </Page>
  );
}

function Page({ children }) {
  return <div className="min-h-screen bg-void text-chalk px-6 py-10">{children}</div>;
}
