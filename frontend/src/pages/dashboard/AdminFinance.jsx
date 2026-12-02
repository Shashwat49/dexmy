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

  useEffect(() => {
    api.get("/admin/finance/summary")
      .then((response) => setData(response.data))
      .catch((err) => setError(err.response?.data?.detail || "Unable to load finance summary."))
      .finally(() => setLoading(false));
  }, []);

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
        </>}
      </div>
    </DashboardLayout>
  );
}
