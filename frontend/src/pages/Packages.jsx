import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import SEO from "../components/SEO";
import { getPackages, getPackageCurrencies } from "../api/packages";
import { getAcademicPrograms } from "../api/academicPrograms";
import { getPackagesForSelection } from "../utils/packageSelection";
import { addPackageToCart, readPackageCart, subscribePackageCart } from "../utils/packageCart";


export default function Packages() {
  const [packages, setPackages] = useState([]);
  const [supportedCurrencies, setSupportedCurrencies] = useState(["INR", "USD"]);
  const [programs, setPrograms] = useState([]);
  const [selectedProgramId, setSelectedProgramId] = useState(() => new URLSearchParams(window.location.search).get("program") || "");
  const [selectedSubjectId, setSelectedSubjectId] = useState(() => new URLSearchParams(window.location.search).get("subject") || "");
  const [currency, setCurrency] = useState(() => {
    const requestedCurrency = new URLSearchParams(window.location.search).get("currency");
    return ["INR", "USD", "GBP", "EUR"].includes(requestedCurrency) ? requestedCurrency : "";
  });
  const [error, setError] = useState("");
  const [cart, setCart] = useState(readPackageCart);
  const [cartMessage, setCartMessage] = useState("");
  const [loading, setLoading] = useState(true);
  const searchParams = new URLSearchParams(window.location.search);
  const freeClassLimitReached = searchParams.get("reason") === "free-class-limit";
  const subjectPackageRequired = searchParams.get("reason") === "subject-package-required";

  useEffect(() => subscribePackageCart(() => setCart(readPackageCart())), []);

  useEffect(() => {
    let mounted = true;
    Promise.all([getAcademicPrograms(), getPackages(), getPackageCurrencies().catch(() => ({ currencies: ["INR", "USD"] }))])
      .then(([programData, packageData, currencyData]) => {
        if (!mounted) return;
        const availablePrograms = Array.isArray(programData) ? programData : [];
        setPrograms(availablePrograms);
        setPackages(Array.isArray(packageData) ? packageData : []);
        const enabledCurrencies = Array.isArray(currencyData?.currencies) ? currencyData.currencies : ["INR", "USD"];
        setSupportedCurrencies(enabledCurrencies);
        if (currency && !enabledCurrencies.includes(currency)) setCurrency("");
        if (selectedSubjectId && !selectedProgramId) {
          const matchingProgram = availablePrograms.find((program) => program.subjects?.some((subject) => String(subject.id) === String(selectedSubjectId)));
          if (matchingProgram) setSelectedProgramId(String(matchingProgram.id));
        }
      })
      .catch(() => { if (mounted) setError("Unable to load subjects or verify current package pricing. Please refresh to try again."); })
      .finally(() => { if (mounted) setLoading(false); });
    return () => { mounted = false; };
  }, []);

  const selectedProgram = programs.find((program) => String(program.id) === selectedProgramId);
  const availableSubjects = selectedProgram?.subjects || [];
  const selectedSubject = availableSubjects.find((subject) => String(subject.id) === selectedSubjectId);
  const boardPrograms = programs.filter((program) => program.program_type === "board");
  const examPrograms = programs.filter((program) => program.program_type === "exam");
  const visible = useMemo(
    () => getPackagesForSelection(packages, selectedSubjectId, currency),
    [packages, selectedSubjectId, currency],
  );

  return (
    <div className="min-h-screen bg-void text-chalk">
      <SEO title="Packages | Dexmy" description="Explore Dexmy tutoring class packages and per-class pricing." path="/packages" />
      <header className="border-b border-chalk-faint px-6 py-5">
        <div className="mx-auto flex max-w-6xl items-center justify-between gap-4">
          <Link to="/" aria-label="Dexmy home" className="inline-flex shrink-0 items-center"><img src="/dexmy-logo-bg-removed.png" alt="Dexmy" className="h-9 w-auto object-contain sm:h-10" /></Link>
          <div className="flex items-center gap-2">
            <Link to="/checkout/cart" className="inline-flex items-center gap-2 rounded-xl border border-chalk-faint bg-panel px-4 py-2.5 text-sm font-semibold text-chalk transition-colors hover:border-brand-gold">
              Cart <span className="rounded-full bg-brand-gold/15 px-2 py-0.5 text-xs text-brand-gold">{cart.length}</span>
            </Link>
            <Link to="/dashboard" className="inline-flex items-center rounded-xl border border-chalk-faint bg-panel px-4 py-2.5 text-sm font-semibold text-chalk-muted transition-colors hover:border-brand-gold hover:text-chalk">Back to Dashboard</Link>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-6xl px-5 py-10 sm:px-6 sm:py-14">
        <div className="mx-auto max-w-2xl text-center">
          <p className="text-sm font-semibold uppercase tracking-widest text-brand-red">Explore Packages</p>
          <h1 className="mt-3 text-3xl font-semibold sm:text-5xl">Choose your learning journey</h1>
          <p className="mt-4 text-chalk-muted">Choose your board or examination, select a subject, then choose your payment currency.</p>
        </div>

        {freeClassLimitReached && <div className="mx-auto mt-8 max-w-3xl rounded-2xl border border-brand-gold/40 bg-brand-gold/10 px-6 py-5 text-center"><p className="font-semibold text-brand-gold">You’ve exhausted your 2 free classes.</p><p className="mt-1 text-sm leading-6 text-chalk-muted">Choose a package below to continue booking classes.</p></div>}
        {subjectPackageRequired && <div className="mx-auto mt-8 max-w-3xl rounded-2xl border border-brand-gold/40 bg-brand-gold/10 px-6 py-5 text-center"><p className="font-semibold text-brand-gold">Choose a package for this subject.</p><p className="mt-1 text-sm leading-6 text-chalk-muted">Your current active packages do not include this subject, or have no remaining credits. Select a package below to continue.</p></div>}
        {cartMessage && <div role="status" className="mx-auto mt-5 max-w-3xl rounded-xl border border-brand-gold/30 bg-brand-gold/10 px-4 py-3 text-center text-sm text-brand-gold">{cartMessage}</div>}
        {error && <div role="alert" className="mx-auto mt-8 max-w-3xl rounded-xl border border-red-400/30 bg-red-500/10 px-5 py-4 text-center text-sm text-red-300">{error}</div>}

        <section aria-labelledby="program-heading" className="mt-10">
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
            <h2 id="program-heading" className="text-lg font-semibold"><span className="mr-2 text-brand-gold">1</span>Choose your board or examination</h2>
            {selectedProgram && <button type="button" onClick={() => { setSelectedProgramId(""); setSelectedSubjectId(""); setCurrency(""); }} className="text-sm font-semibold text-brand-gold underline underline-offset-4">Edit selection</button>}
          </div>
          {loading ? <p className="rounded-xl border border-chalk-faint bg-panel p-5 text-sm text-chalk-muted" role="status">Loading boards, examinations and packages…</p>
            : programs.length === 0 ? <p className="rounded-xl border border-chalk-faint bg-panel p-5 text-sm text-chalk-muted">No academic programmes are currently available.</p>
              : <>
                <h3 className="mb-3 text-xs font-semibold uppercase tracking-widest text-chalk-muted">School boards and curricula</h3>
                <div className="mb-6 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                  {boardPrograms.map((program) => {
                    const selected = selectedProgramId === String(program.id);
                    const unavailable = !program.subjects?.length;
                    return <button key={program.id} type="button" disabled={unavailable} aria-pressed={selected} onClick={() => { setSelectedProgramId(String(program.id)); setSelectedSubjectId(""); setCurrency(""); }} className={`min-h-20 rounded-xl border p-5 text-left transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-brand-gold disabled:cursor-not-allowed disabled:opacity-50 ${selected ? "border-brand-gold bg-brand-gold/10" : "border-chalk-faint bg-panel hover:border-chalk-muted"}`}>
                      <span className="block font-semibold">{program.name}</span>
                      <span className="mt-1 block text-xs text-chalk-muted">{unavailable ? "Subject mapping pending" : `${program.subjects.length} available subject(s)`}</span>
                    </button>;
                  })}
                </div>
                <h3 className="mb-3 text-xs font-semibold uppercase tracking-widest text-chalk-muted">Standardized and university entrance examinations</h3>
                <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                  {examPrograms.map((program) => {
                    const selected = selectedProgramId === String(program.id);
                    const unavailable = !program.subjects?.length;
                    return <button key={program.id} type="button" disabled={unavailable} aria-pressed={selected} onClick={() => { setSelectedProgramId(String(program.id)); setSelectedSubjectId(""); setCurrency(""); }} className={`min-h-20 rounded-xl border p-5 text-left transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-brand-gold disabled:cursor-not-allowed disabled:opacity-50 ${selected ? "border-brand-gold bg-brand-gold/10" : "border-chalk-faint bg-panel hover:border-chalk-muted"}`}>
                      <span className="block font-semibold">{program.name}</span>
                      <span className="mt-1 block text-xs text-chalk-muted">{unavailable ? "Subject mapping pending" : `${program.subjects.length} available subject(s)`}</span>
                    </button>;
                  })}
                </div>
              </>}
        </section>

        {selectedProgram && <section aria-labelledby="subject-heading" className="mt-10">
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
            <h2 id="subject-heading" className="text-lg font-semibold"><span className="mr-2 text-brand-gold">2</span>Choose a subject for {selectedProgram.name}</h2>
            {selectedSubject && <button type="button" onClick={() => { setSelectedSubjectId(""); setCurrency(""); }} className="text-sm font-semibold text-brand-gold underline underline-offset-4">Edit subject</button>}
          </div>
          {availableSubjects.length === 0 ? <p className="rounded-xl border border-chalk-faint bg-panel p-5 text-sm text-chalk-muted">Subjects for this programme have not been configured yet.</p>
            : <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">{availableSubjects.map((subject) => {
              const selected = selectedSubjectId === String(subject.id);
              return <button key={subject.id} type="button" aria-pressed={selected} onClick={() => { setSelectedSubjectId(String(subject.id)); setCurrency(""); }} className={`min-h-20 rounded-xl border p-5 text-left transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-brand-gold ${selected ? "border-brand-gold bg-brand-gold/10" : "border-chalk-faint bg-panel hover:border-chalk-muted"}`}>
                <span className="font-semibold">{subject.name}</span>
                {subject.description && <span className="mt-2 block text-sm leading-5 text-chalk-muted">{subject.description}</span>}
              </button>;
            })}</div>}
        </section>}
        {selectedSubject && <section aria-labelledby="currency-heading" className="mt-10">
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
            <h2 id="currency-heading" className="text-lg font-semibold"><span className="mr-2 text-brand-gold">3</span>Choose currency</h2>
            <button type="button" onClick={() => setCurrency("")} className="text-sm font-semibold text-brand-gold underline underline-offset-4">Edit currency</button>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            {supportedCurrencies.map((code) => {
              const options = {
                INR: { label: "Indian rupee", symbol: "₹" },
                USD: { label: "US dollar", symbol: "$" },
                GBP: { label: "British pound", symbol: "£" },
                EUR: { label: "Euro", symbol: "€" },
              };
              const option = options[code];
              return <button key={code} type="button" aria-pressed={currency === code} onClick={() => setCurrency(code)} className={`rounded-xl border px-5 py-4 text-left font-semibold transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-brand-gold ${currency === code ? "border-brand-gold bg-brand-gold/10" : "border-chalk-faint bg-panel hover:border-chalk-muted"}`}><span aria-hidden="true" className="mr-3 text-brand-gold">{option.symbol}</span>{code} · {option.label}</button>;
            })}
          </div>
        </section>}

        {selectedSubject && currency && <section aria-labelledby="plans-heading" className="mt-10">
          <div className="mb-5"><p className="text-sm text-chalk-muted">{selectedProgram?.name} · {selectedSubject.name} · {currency}</p><h2 id="plans-heading" className="mt-1 text-2xl font-semibold">4. Available packages</h2></div>
          {visible.length ? <div className="grid gap-5 sm:grid-cols-2 lg:grid-cols-3">{visible.map((pkg) => <PackageCard key={pkg.id} pkg={pkg} currency={currency} subjectId={selectedSubjectId} onAdd={(classCount) => {
            const result = addPackageToCart({ packageId: pkg.id, subjectId: selectedSubjectId, currency, classCount });
            setCart(result.cart);
            setCartMessage(result.added ? `${pkg.name} added to your cart.` : result.reason === "duplicate" ? "This package is already in your cart for the selected subject." : result.reason === "currency" ? "Your cart uses a different currency. Finish or clear that cart before adding another currency." : "This item could not be added to your cart.");
          }} />)}</div>
            : <p className="rounded-xl border border-chalk-faint bg-panel p-6 text-sm leading-6 text-chalk-muted">There are no active packages for {selectedSubject.name} in {currency} yet. Choose another currency or subject, or check back later.</p>}
          {visible.length > 0 && <p className="mt-8 text-center text-xs text-chalk-muted">Prices are per class. Your package total is calculated at checkout. Unassigned legacy plans remain available until administrators assign subjects.</p>}
        </section>}
      </main>
    </div>
  );
}

function PackageCard({ pkg, currency, subjectId, onAdd }) {
  const [classCount, setClassCount] = useState(Number(pkg.class_count));
  const originalPrice = Number(pkg.price);
  const discountPercent = Number(pkg.discount_percent ?? 25);
  const discountedPrice = originalPrice * (1 - discountPercent / 100);
  const custom = Boolean(pkg.is_custom);
  const originalTotal = originalPrice * classCount;
  const savings = Math.round(originalTotal * discountPercent) / 100;
  const payableTotal = originalTotal - savings;
  const symbol = ({ INR: "₹", USD: "$", GBP: "£", EUR: "€" })[currency] || currency;
  const checkoutUrl = `/checkout/package?package=${encodeURIComponent(pkg.id)}&currency=${currency}&subject=${encodeURIComponent(subjectId)}&classCount=${classCount}`;
  return <article className="flex flex-col rounded-2xl border border-chalk-faint bg-panel p-6">
    {pkg.class_count === 75 && <span className="mb-3 inline-flex w-fit rounded-full bg-brand-gold/15 px-3 py-1 text-xs font-semibold text-brand-gold">Recommended · Accelerator</span>}
    <div className="text-sm text-chalk-muted">{custom ? "Custom package" : `${pkg.class_count} live classes`}</div>
    <h3 className="mt-2 text-xl font-semibold">{pkg.name}</h3>
    {custom && <label className="mt-4 block text-sm text-chalk-muted">
      Number of classes ({pkg.custom_min_classes || 25}–{pkg.custom_max_classes || 500})
      <input type="number" min={pkg.custom_min_classes || 25} max={pkg.custom_max_classes || 500} step="1" value={classCount} onChange={(event) => setClassCount(Number(event.target.value))} className="mt-2 w-full rounded-lg border border-chalk-faint bg-panel-2 px-3 py-2.5 text-chalk" />
    </label>}
    <div className="mt-6">
      <div className="text-sm text-chalk-muted line-through">{symbol}{originalPrice.toFixed(2)} / class</div>
      <div className="mt-1"><span className="text-4xl font-semibold">{symbol}{discountedPrice.toFixed(2)}</span><span className="ml-2 text-sm text-chalk-muted">/ class</span></div>
      <span className="mt-2 inline-flex rounded-full bg-brand-red/10 px-2.5 py-1 text-xs font-semibold text-brand-red">{discountPercent}% OFF</span>
    </div>
    <div className="mt-4 space-y-1 text-sm">
      <p className="text-chalk-muted">{classCount} classes · Original {symbol}{originalTotal.toFixed(2)}</p>
      <p className="text-brand-gold">You save {symbol}{savings.toFixed(2)}</p>
      <p className="text-lg font-bold">Pay {symbol}{payableTotal.toFixed(2)}</p>
    </div>
    <button type="button" onClick={() => onAdd(classCount)} disabled={!Number.isInteger(classCount) || classCount < (pkg.custom_min_classes || 25) || classCount > (pkg.custom_max_classes || 500)} className="mt-7 inline-flex justify-center rounded-xl border border-brand-gold px-4 py-3 text-sm font-semibold text-brand-gold transition-colors hover:bg-brand-gold/10 disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-gold">Add to cart</button>
    <Link to={checkoutUrl} className="mt-2 inline-flex justify-center rounded-xl bg-brand-red px-4 py-3 text-sm font-semibold focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-gold">Buy this package now</Link>
  </article>;
}
