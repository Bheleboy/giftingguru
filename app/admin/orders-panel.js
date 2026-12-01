"use client";

import { useCallback, useEffect, useState } from "react";

const LABELS = {
  paid: "Paid - processing",
  supplier_ready: "Place with SMD",
  supplier_ordered: "Ordered with SMD",
  shipped: "Shipped",
};

function rands(v) {
  return "R " + Number(v || 0).toLocaleString("en-ZA", { minimumFractionDigits: 2 });
}

function OrderCard({ order, token, onDone }) {
  const [ref, setRef] = useState("");
  const [payRef, setPayRef] = useState("");
  const [smdTotal, setSmdTotal] = useState("");
  const [tracking, setTracking] = useState("");
  const [courier, setCourier] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  const so = Array.isArray(order.supplier_orders) ? order.supplier_orders[0] : order.supplier_orders;
  const c = order.customers || {};
  const a = order.shipping_address || {};
  const test = so?.raw_status?.test;

  async function act(action) {
    setBusy(true); setMsg("");
    try {
      const response = await fetch("/api/admin/orders", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer " + token },
        body: JSON.stringify({ orderId: order.id, action, supplierReference: ref, paymentReference: payRef, smdTotal, trackingNumber: tracking, courier }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "Update failed");
      if (result.warning) { setMsg(result.warning); return; }
      if (result.packing) { setMsg(result.message); return; }
      if (result.po) { setMsg(`Purchase order ${result.po} emailed. ${result.amountCheck?.note || ""}`); if (action === "resend_po") return; }
      onDone();
    } catch (error) { setMsg(error.message); }
    finally { setBusy(false); }
  }

  async function downloadPo() {
    setBusy(true); setMsg("");
    try {
      const response = await fetch("/api/admin/orders/po?orderId=" + encodeURIComponent(order.id), { headers: { authorization: "Bearer " + token } });
      if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || "Could not build PO");
      const name = (response.headers.get("content-disposition") || "").match(/filename="([^"]+)"/)?.[1] || "purchase-order.pdf";
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement("a"); link.href = url; link.download = name; link.click();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    } catch (error) { setMsg(error.message); }
    finally { setBusy(false); }
  }

  const ready = ref.trim() && payRef.trim() && Number(String(smdTotal).replace(/[^\d.]/g, "")) > 0;

  return (
    <div className="field" style={{ borderTop: "1px solid #e4e7ec", paddingTop: 12 }}>
      <p><b>{order.order_number}</b> {test ? <b style={{ color: "#b54708" }}>TEST</b> : null} - {LABELS[order.status] || order.status} - {rands(order.total)}</p>
      <p>{c.first_name} {c.last_name} - {c.phone} - {c.email}<br />{[a.line1, a.line2, a.suburb, a.city, a.province, a.postalCode].filter(Boolean).join(", ")}</p>
      <p>{(order.order_items || []).map((i) => `${i.quantity} x ${i.sku} (${i.product_name})`).join("; ")}</p>
      {so?.raw_status?.auto ? <p>SMD auto-order: <b>{{ placing: "placing now", submitting: "submitting", placed: "placed", failed_before_submit: "failed - place manually below", failed_after_submit: "CHECK SMD order history before doing anything", submitted_unparsed: "CHECK SMD order history before doing anything" }[so.raw_status.auto] || so.raw_status.auto}</b>{so.raw_status.auto_error ? ` - ${so.raw_status.auto_error}` : ""}</p> : null}
      {so ? <p>Expected SMD cost: {rands(so.expected_total)} incl VAT{order.supplier_order_reference ? ` - SMD ref ${order.supplier_order_reference}` : ""}</p> : <p>Supplier order not created yet.</p>}
      {(order.status === "supplier_ready" || order.status === "paid") && so ? (
        <>
          <label>SMD order number (e.g. ORD1194119)</label>
          <input value={ref} onChange={(e) => setRef(e.target.value)} disabled={busy} />
          <label>SMD payment reference (e.g. FU4CAQMB)</label>
          <input value={payRef} onChange={(e) => setPayRef(e.target.value)} disabled={busy} />
          <label>SMD total to pay (incl VAT and delivery)</label>
          <input value={smdTotal} onChange={(e) => setSmdTotal(e.target.value)} inputMode="decimal" disabled={busy} />
          <button className="btn" disabled={busy || !ready} onClick={() => act("ordered")}>{busy ? "Saving..." : "Save SMD order and email purchase order"}</button>
        </>
      ) : null}
      {order.status === "supplier_ordered" && so?.raw_status?.payment_reference ? (
        <p>
          SMD to pay: <b>{rands(so.raw_status.smd_total)}</b>, ref <b>{so.raw_status.payment_reference}</b>{" "}
          <button className="btn" disabled={busy} onClick={downloadPo}>Download PO</button>{" "}
          <button className="btn" disabled={busy} onClick={() => act("resend_po")}>Resend PO email</button>
        </p>
      ) : null}
      {["paid", "supplier_ready", "supplier_ordered"].includes(order.status) && c.email ? (
        <p><button className="btn" disabled={busy} onClick={() => act("packing")}>{busy ? "Sending..." : "Email customer: order is being packed"}</button></p>
      ) : null}
      {order.status === "supplier_ordered" ? (
        <>
          <label>Courier</label>
          <input value={courier} onChange={(e) => setCourier(e.target.value)} disabled={busy} />
          <label>Tracking number</label>
          <input value={tracking} onChange={(e) => setTracking(e.target.value)} disabled={busy} />
          <button className="btn" disabled={busy} onClick={() => act("shipped")}>{busy ? "Saving..." : "Mark shipped and email customer"}</button>
        </>
      ) : null}
      {msg ? <div className="status">{msg}</div> : null}
    </div>
  );
}

export default function OrdersPanel({ token }) {
  const [orders, setOrders] = useState(null);
  const [error, setError] = useState("");
  const load = useCallback(async () => {
    setError("");
    try {
      const response = await fetch("/api/admin/orders", { headers: { authorization: "Bearer " + token }, cache: "no-store" });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "Could not load orders");
      setOrders(result.orders);
    } catch (e) { setError(e.message); }
  }, [token]);
  useEffect(() => { load(); }, [load]);

  return (
    <section className="panel">
      <h2>Orders to fulfil</h2>
      <button className="btn" onClick={load}>Refresh</button>
      {error ? <div className="status">{error}</div> : null}
      {orders && !orders.length ? <p>No paid orders waiting.</p> : null}
      {(orders || []).map((o) => <OrderCard key={o.id} order={o} token={token} onDone={load} />)}
    </section>
  );
}
