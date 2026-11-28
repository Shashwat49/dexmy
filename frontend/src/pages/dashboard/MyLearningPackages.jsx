import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { getPackageEntitlements, getPackageInvoice } from "../../api/packagePayments";
import { buildSchedulingWhatsAppUrl } from "../../utils/whatsappScheduling";

const money = (amount, currency) => {
  if (amount == null) return "—";
  const value = Number(amount);
  if (!Number.isFinite(value)) return "—";
  try {
    return new Intl.NumberFormat(undefined, { style: "currency", currency: currency || "INR", maximumFractionDigits: 2 }).format(value);
  } catch {
    return `${currency || ""} ${value.toFixed(2)}`.trim();
  }
};

const date = (value) => value ? new Date(value).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" }) : "—";

function PackageCard({ item, onDownloadInvoice, downloading }) {
  const unlimited = Boolean(item.is_unlimited);
  const total = Number(item.total_classes || 0);
  const used = Math.max(0, Number(item.classes_used || 0));
  const completed = Math.max(0, Number(item.completed_classes || 0));
  const scheduled = Math.max(0, Number(item.scheduled_classes || 0));
  const records = Array.isArray(item.class_records) ? item.class_records : [];
  const remaining = unlimited ? null : Math.max(0, Number(item.classes_remaining ?? total - used));
  const progress = unlimited || total <= 0 ? null : Math.min(100, Math.max(0, Number(item.progress_percent ?? (used / total) * 100)));
  const subject = item.selected_subject_id != null
    ? item.subjects?.find((entry) => Number(entry.id) === Number(item.selected_subject_id))?.name
    : null;
  const subjects = subject
    ? [subject]
    : (item.subjects || []).map((entry) => entry.name).filter(Boolean);

  return (
    <article className="rounded-2xl border border-chalk-faint bg-panel p-5 sm:p-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-xs font-semibold uppercase tracking-wider text-brand-gold">Learning package</p>
          <h2 className="mt-1 break-words text-lg font-semibold">{item.package_name || "Tutoring package"}</h2>
          {subjects.length > 0 && <p className="mt-1 text-sm text-chalk-muted">{subjects.join(" · ")}</p>}
          {!subject && subjects.length === 0 && <p className="mt-1 text-sm text-chalk-muted">Subject not restricted</p>}
          {item.student_name && <p className="mt-1 text-xs text-chalk-muted">For {item.student_name}</p>}
        </div>
        <span className={`rounded-full px-3 py-1 text-xs font-semibold capitalize ${item.status === "active" ? "bg-green-500/10 text-green-400" : "bg-panel-2 text-chalk-muted"}`}>{String(item.status || "unknown").replaceAll("_", " ")}</span>
      </div>

      <div className="mt-5 grid grid-cols-2 gap-2 sm:grid-cols-4 sm:gap-3">
        <Stat label="Purchased" value={unlimited ? "Unlimited" : total} />
        <Stat label="Completed" value={completed} />
        <Stat label="Scheduled" value={scheduled} />
        <Stat label="Remaining" value={unlimited ? "Unlimited" : remaining} />
      </div>

      {progress !== null && (
        <div className="mt-4">
          <div className="mb-1.5 flex justify-between text-xs text-chalk-muted"><span>Credits used</span><span>{progress.toFixed(0)}%</span></div>
          <div className="h-2 overflow-hidden rounded-full bg-panel-2"><div className="h-full rounded-full bg-brand-gold transition-all" style={{ width: `${progress}%` }} /></div>
        </div>
      )}

      <dl className="mt-5 grid grid-cols-2 gap-x-4 gap-y-3 border-t border-chalk-faint pt-4 text-sm">
        <div><dt className="text-xs text-chalk-muted">Amount paid</dt><dd className="mt-1 font-medium">{money(item.amount, item.currency)}</dd></div>
        <div><dt className="text-xs text-chalk-muted">Purchased on</dt><dd className="mt-1 font-medium">{date(item.purchased_at)}</dd></div>
        <div><dt className="text-xs text-chalk-muted">Valid until</dt><dd className="mt-1 font-medium">{date(item.expires_at)}</dd></div>
        <div><dt className="text-xs text-chalk-muted">Package ID</dt><dd className="mt-1 truncate font-mono text-xs" title={item.id}>{item.id}</dd></div>
      </dl>

      {item.payment_id && <button type="button" onClick={() => onDownloadInvoice(item.payment_id)} disabled={!!downloading} className="mt-5 inline-flex rounded-lg border border-chalk-faint px-3 py-2 text-sm font-semibold text-brand-gold hover:border-brand-gold disabled:opacity-50">{downloading === item.payment_id ? "Preparing invoice…" : "Download invoice"}</button>}
      <details className="mt-5 border-t border-chalk-faint pt-4">
        <summary className="cursor-pointer text-sm font-semibold text-brand-gold">View class records ({records.length})</summary>
        {records.length === 0 ? (
          <p className="mt-3 text-sm text-chalk-muted">No class records have been added to this package yet.</p>
        ) : (
          <div className="mt-3 space-y-3">
            {records.map((record) => (
              <article key={record.id} className="rounded-xl border border-chalk-faint bg-panel-2 p-4">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div><h3 className="font-semibold">{record.subject} — {record.topic}</h3><p className="mt-1 text-xs text-chalk-muted">{record.started_at ? new Date(record.started_at).toLocaleString() : "Date not recorded"} · {record.duration_minutes || 0} min</p><p className="mt-1 text-xs text-chalk-muted">Teacher: {record.teacher_name || "Not recorded"}</p></div>
                  <span className="rounded-full bg-panel px-2.5 py-1 text-xs capitalize text-chalk-muted">{String(record.status || "unknown").replaceAll("_", " ")}</span>
                </div>
                {record.teacher_notes && <p className="mt-3 whitespace-pre-wrap text-sm text-chalk-muted"><strong className="text-chalk">Teacher notes:</strong> {record.teacher_notes}</p>}
                {record.homework && <p className="mt-2 whitespace-pre-wrap text-sm text-chalk-muted"><strong className="text-chalk">Homework:</strong> {record.homework}</p>}
              </article>
            ))}
            {records.length === 100 && <p className="text-xs text-chalk-muted">Showing the 100 most recent class records.</p>}
          </div>
        )}
      </details>
      {subject && <Link to={`/packages?subject=${encodeURIComponent(item.selected_subject_id)}&currency=${encodeURIComponent(item.currency || "INR")}`} className="mt-5 inline-flex text-sm font-semibold text-brand-gold underline underline-offset-4">Explore more {subject} classes</Link>}
    </article>
  );
}

function Stat({ label, value }) {
  return <div className="rounded-xl border border-chalk-faint bg-panel-2 p-3 sm:p-4"><p className="text-[11px] text-chalk-muted sm:text-xs">{label}</p><p className="mt-1 text-lg font-semibold sm:text-2xl">{value}</p></div>;
}

export default function MyLearningPackages() {
  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [downloadingPaymentId, setDownloadingPaymentId] = useState(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const result = await getPackageEntitlements();
      setItems(Array.isArray(result?.items) ? result.items : []);
    } catch (err) {
      setError(err.response?.data?.detail || "Unable to load your learning packages. Please try again.");
      setItems([]);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  const packagesToSchedule = items.filter((item) => {
    if (item.status !== "active" || item.is_unlimited) return false;
    return Number(item.classes_scheduled_total || 0) < Number(item.total_classes || 0);
  });
  const classesToSchedule = packagesToSchedule.reduce(
    (sum, item) => sum + Math.max(0, Number(item.total_classes || 0) - Number(item.classes_scheduled_total || 0)),
    0,
  );
  const schedulingWhatsAppUrl = packagesToSchedule.length
    ? buildSchedulingWhatsAppUrl(packagesToSchedule)
    : "";

  const downloadInvoice = async (paymentId) => {
    if (downloadingPaymentId) return;
    setDownloadingPaymentId(paymentId);
    setError("");
    try {
      const blob = await getPackageInvoice(paymentId);
      const url = window.URL.createObjectURL(new Blob([blob], { type: "application/pdf" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = `dexmy-invoice-${paymentId}.pdf`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.URL.revokeObjectURL(url);
    } catch (err) {
      setError(err.response?.data?.detail || "Unable to download this invoice.");
    } finally {
      setDownloadingPaymentId(null);
    }
  };

  return (
    <>
      <header className="border-b border-chalk-faint px-5 py-5 sm:px-8">
        <p className="text-xs font-semibold uppercase tracking-widest text-brand-gold">Your learning</p>
        <h1 className="mt-1 font-display text-2xl">My Learning Packages</h1>
        <p className="mt-1 text-sm text-chalk-muted">Each purchase is shown separately with its own class balance.</p>
      </header>
      <main className="flex-1 overflow-auto px-5 py-6 sm:px-8 sm:py-8">
        {!loading && packagesToSchedule.length > 0 && (
          <section className="mb-6 rounded-2xl border border-brand-gold/40 bg-brand-gold/10 p-5 sm:p-6">
            <p className="text-xs font-semibold uppercase tracking-widest text-brand-gold">Welcome to Dexmy</p>
            <h2 className="mt-1 text-lg font-semibold">Let’s schedule your classes</h2>
            <p className="mt-2 text-sm leading-6 text-chalk-muted">
              {classesToSchedule} {classesToSchedule === 1 ? "class is" : "classes are"} still waiting to be scheduled across {packagesToSchedule.length} active package{packagesToSchedule.length === 1 ? "" : "s"}.
              Send Dexmy the package details below and the team can arrange them through the existing scheduling process.
            </p>
            <a href={schedulingWhatsAppUrl} target="_blank" rel="noopener noreferrer" className="mt-4 inline-flex rounded-xl bg-[#25D366] px-4 py-3 text-sm font-bold text-[#082b16] hover:brightness-105">
              Send message to Dexmy
            </a>
            <p className="mt-2 text-xs text-chalk-muted">WhatsApp opens with a prepared message. You still need to press Send; opening WhatsApp does not notify Dexmy.</p>
          </section>
        )}
        {error && <div role="alert" className="mb-5 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-red-400/30 bg-red-500/10 px-4 py-3 text-sm text-red-300"><span>{error}</span><button type="button" onClick={load} className="font-semibold underline">Retry</button></div>}
        {loading ? <p role="status" className="text-sm text-chalk-muted">Loading your packages…</p> : items.length === 0 ? (
          <section className="mx-auto max-w-xl rounded-2xl border border-chalk-faint bg-panel p-8 text-center">
            <h2 className="text-xl font-semibold">No learning packages yet</h2>
            <p className="mt-2 text-sm leading-6 text-chalk-muted">When you purchase a package, its class balance and purchase details will appear here.</p>
            <Link to="/packages" className="mt-5 inline-flex rounded-xl bg-brand-red px-5 py-3 text-sm font-semibold">Explore packages</Link>
          </section>
        ) : (
          <>
            <div className="mb-5 flex flex-wrap items-center justify-between gap-2 text-sm text-chalk-muted"><span>{items.length} purchase{items.length === 1 ? "" : "s"}</span><Link to="/packages" className="font-semibold text-brand-gold underline underline-offset-4">Buy another package</Link></div>
            <div className="grid gap-4 xl:grid-cols-2">{items.map((item) => <PackageCard key={item.id} item={item} onDownloadInvoice={downloadInvoice} downloading={downloadingPaymentId} />)}</div>
          </>
        )}
      </main>
    </>
  );
}
