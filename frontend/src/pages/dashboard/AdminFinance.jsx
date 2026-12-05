import { useEffect, useState } from "react";
import DashboardLayout from "../../components/dashboard/DashboardLayout";
import api from "../../api/client";

const money = (value, currency = "INR") => new Intl.NumberFormat(undefined, {
  style: "currency",
  currency,
  maximumFractionDigits: 2,
}).format(Number(value || 0));

export default function AdminFinance() {
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [provider, setProvider] = useState("razorpay");
  const [file, setFile] = useState(null);
  const [imports, setImports] = useState([]);
  const [importing, setImporting] = useState(false);
  const [notice, setNotice] = useState("");

  useEffect(() => {
    Promise.all([
      api.get("/admin/finance/summary"),
      api.get("/admin/finance/payments/settlements/imports"),
    ])
      .then(([summary, importList]) => {
        setData(summary.data);
        setImports(importList.data?.items || []);
      })
      .catch((err) => setError(err.response?.data?.detail || "Unable to load finance summary."))
      .finally(() => setLoading(false));
  }, []);

  const importSettlement = async (event) => {
    event.preventDefault();
    if (!file) return;
    setImporting(true);
    setError("");
    setNotice("");
    const form = new FormData();
    form.append("provider", provider);
    form.append("file", file);
    try {
      const response = await api.post("/admin/finance/payments/settlements/import", form);
      setNotice(response.data?.message || "Settlement report imported.");
      const importList = await api.get("/admin/finance/payments/settlements/imports");
      setImports(importList.data?.items || []);
      setFile(null);
    } catch (err) {
      setError(err.response?.data?.detail || "Unable to import settlement report.");
    } finally {
      setImporting(false);
    }
  };

  const rows = data ? [
    ["INR payments received", money(data.total_paid)],
    ["INR refunds recorded", money(data.total_refunded)],
    ["Indicative INR conversion", money(data.estimated_settlement_inr)],
    ["Actual INR settlement", money(data.actual_settlement_inr)],
    ["Paid payments", data.paid_payments],
    ["Failed payments", data.failed_payments],
    ["Draft payouts", data.draft_payouts],
    ["Approved payouts", data.approved_payouts],
    ["Held payouts", data.held_payouts],
    ["Outstanding payouts", money(data.outstanding_payout_amount)],
  ] : [];

  return (
    <DashboardLayout>
      <div className="border-b border-chalk-faint px-8 py-5.5">
        <h1 className="font-display text-2xl">Finance</h1>
        <p className="mt-1 text-sm text-chalk-muted">Payment and payout reconciliation overview. Foreign-currency payments are reported separately; indicative INR conversions are not provider settlement confirmations.</p>
      </div>
      <div className="flex-1 overflow-auto px-8 py-7">
        {error && <div className="mb-5 rounded-xl border border-brand-red/30 bg-brand-red/10 px-5 py-4 text-sm text-brand-red">{error}</div>}
        {notice && <div className="mb-5 rounded-xl border border-green-500/20 bg-green-500/10 px-5 py-4 text-sm text-green-400">{notice}</div>}
        {loading ? <p className="text-sm text-chalk-muted">Loading finance summary…</p> : <>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            {rows.map(([label, value]) => <div key={label} className="rounded-xl border border-chalk-faint bg-panel-2 p-5">
              <div className="text-xs text-chalk-muted">{label}</div>
              <div className="mt-2 font-display text-xl">{value ?? 0}</div>
            </div>)}
          </div>
          <section className="mt-8 rounded-xl border border-chalk-faint bg-panel p-5">
            <h2 className="font-semibold">Payment totals by transaction currency</h2>
            <p className="mt-1 text-xs text-chalk-muted">Amounts are not added across currencies.</p>
            <div className="mt-4 overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead><tr className="border-b border-chalk-faint text-xs text-chalk-muted"><th className="py-2">Currency</th><th className="py-2 text-right">Paid</th><th className="py-2 text-right">Refunded</th></tr></thead>
                <tbody>{(data?.currency_totals || []).map((item) => <tr key={item.currency} className="border-b border-chalk-faint/60"><td className="py-3 font-semibold">{item.currency}</td><td className="py-3 text-right">{money(item.paid_amount, item.currency)}</td><td className="py-3 text-right">{money(item.refunded_amount, item.currency)}</td></tr>)}</tbody>
              </table>
            </div>
          </section>
          <section className="mt-8 rounded-xl border border-chalk-faint bg-panel p-5">
            <h2 className="font-semibold">Provider settlement reconciliation</h2>
            <p className="mt-2 text-xs leading-5 text-chalk-muted">
              Upload a CSV containing provider payment/charge IDs and an explicit `actual_settlement_amount_inr` column.
              Dexmy does not estimate or convert settlement values. CSV files and provider-payment IDs are de-duplicated.
            </p>
            <form onSubmit={importSettlement} className="mt-4 flex flex-wrap items-end gap-3">
              <label className="text-xs text-chalk-muted">Provider
                <select value={provider} onChange={(e) => setProvider(e.target.value)} className="mt-1 block rounded-lg border border-chalk-faint bg-panel-2 px-3 py-2 text-sm text-chalk">
                  <option value="razorpay">Razorpay</option><option value="stripe">Stripe</option>
                </select>
              </label>
              <label className="text-xs text-chalk-muted">Settlement CSV
                <input type="file" accept=".csv,text/csv" onChange={(e) => setFile(e.target.files?.[0] || null)} className="mt-1 block text-sm text-chalk-muted" />
              </label>
              <button type="submit" disabled={!file || importing} className="rounded-lg bg-brand-gold px-4 py-2 text-sm font-semibold text-[#201707] disabled:opacity-50">{importing ? "Importing…" : "Import report"}</button>
            </form>
            <div className="mt-5 overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead><tr className="border-b border-chalk-faint text-xs text-chalk-muted"><th className="py-2">Provider</th><th className="py-2">File</th><th className="py-2 text-right">Rows</th><th className="py-2 text-right">Matched</th><th className="py-2 text-right">Unmatched</th><th className="py-2">Imported</th></tr></thead>
                <tbody>
                  {imports.map((item) => <tr key={item.id} className="border-b border-chalk-faint/60"><td className="py-3 capitalize">{item.provider}</td><td className="py-3">{item.filename}</td><td className="py-3 text-right">{item.row_count}</td><td className="py-3 text-right">{item.matched_count}</td><td className="py-3 text-right">{item.unmatched_count}</td><td className="py-3 text-chalk-muted">{item.created_at ? new Date(item.created_at).toLocaleString() : "—"}</td></tr>)}
                  {imports.length === 0 && <tr><td colSpan="6" className="py-6 text-chalk-muted">No settlement reports imported.</td></tr>}
                </tbody>
              </table>
            </div>
          </section>
        </>}
      </div>
    </DashboardLayout>
  );
}
