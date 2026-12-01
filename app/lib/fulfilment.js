import "server-only";

import { buildPurchaseOrder, rands as poRands, SMD_BENEFICIARY } from "./purchase-order";

// Runs once, when an order first becomes paid. Creates the supplier order and
// hands it to the supplier's order channel. Channels are pluggable per store:
//   manual      - email the reseller an order pack; reseller places it on the SMD portal (today)
//   smd_email   - email a structured purchase order straight to SMD's order desk (needs SMD to agree)
//   smd_api     - call an SMD ordering API (needs SMD to provide one)
// Paying the supplier is a separate step (see payment_method below) so a payouts
// provider can be added later without changing any of this.

const FROM = "GiftingGuru Orders <orders@send.giftingguru.co.za>";
// Customer-facing updates go out as hello@. If Resend has not verified the root domain,
// sendEmail falls back to FROM with replies going to hello@.
const CUSTOMER_FROM = "GiftingGuru <hello@giftingguru.co.za>";
const FALLBACK_NOTIFY = ["embhele@gmail.com"];

function rands(value) {
  return "R " + Number(value || 0).toLocaleString("en-ZA", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

function addressLines(a = {}) {
  return [a.recipient, a.line1, a.line2, a.suburb, a.city, a.province, a.postalCode, a.country].filter(Boolean);
}

export async function sendEmail({ to, subject, html, replyTo, idempotencyKey, attachments, from }) {
  if (!process.env.RESEND_API_KEY) throw new Error("RESEND_API_KEY missing");
  const send = (sender, key) => fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + process.env.RESEND_API_KEY,
      "Content-Type": "application/json",
      ...(key ? { "Idempotency-Key": key } : {}),
    },
    body: JSON.stringify({ from: sender, to, subject, html, reply_to: replyTo, ...(attachments?.length ? { attachments } : {}) }),
  });
  let response = await send(from || FROM, idempotencyKey);
  let result = await response.json().catch(() => ({}));
  // Custom sender not allowed (domain not verified in Resend): retry from the verified sender.
  if (!response.ok && from && from !== FROM && (response.status === 403 || /domain|verif/i.test(result.message || ""))) {
    response = await send(FROM, idempotencyKey ? idempotencyKey + "-fb" : undefined);
    result = await response.json().catch(() => ({}));
  }
  if (!response.ok) throw new Error(result.message || "Resend failed (" + response.status + ")");
  return result.id;
}

async function logEvent(db, { order, supplierOrderId, type, status, details }) {
  await db.from("fulfilment_events").insert({
    store_id: order.store_id,
    order_id: order.id,
    supplier_order_id: supplierOrderId || null,
    event_type: type,
    status,
    details: details || {},
  });
}

async function loadContext(db, order) {
  const [{ data: items }, { data: customer }, { data: store }, { data: supplier }] = await Promise.all([
    db.from("order_items").select("sku,product_name,quantity,wholesale_unit_price,retail_unit_price,line_total").eq("order_id", order.id),
    db.from("customers").select("email,first_name,last_name,phone").eq("id", order.customer_id).maybeSingle(),
    db.from("stores").select("id,name,vat_pct,store_branding(support_email)").eq("id", order.store_id).maybeSingle(),
    db.from("suppliers").select("id,code,name,base_url").eq("code", "SMD").maybeSingle(),
  ]);
  const { data: connection } = supplier
    ? await db.from("supplier_connections").select("settings").eq("store_id", order.store_id).eq("supplier_id", supplier.id).maybeSingle()
    : { data: null };
  const branding = Array.isArray(store?.store_branding) ? store.store_branding[0] : store?.store_branding;
  const settings = connection?.settings || {};
  const vatMultiplier = 1 + Number(store?.vat_pct ?? 15) / 100;
  const supplierCostExVat = (items || []).reduce((sum, i) => sum + Number(i.wholesale_unit_price || 0) * Number(i.quantity || 0), 0);
  return {
    items: items || [],
    customer: customer || {},
    storeName: store?.name || "GiftingGuru",
    supportEmail: branding?.support_email || "hello@giftingguru.co.za",
    supplier,
    settings,
    channel: settings.order_channel || "manual",
    notify: settings.notify_emails?.length ? settings.notify_emails : [branding?.support_email, ...FALLBACK_NOTIFY].filter(Boolean),
    supplierCostExVat,
    supplierCostInclVat: Math.round(supplierCostExVat * vatMultiplier * 100) / 100,
  };
}

function customerConfirmationHtml(ctx, order, testMode) {
  const rows = ctx.items.map((i) => `<tr><td style="padding:6px 0">${esc(i.product_name)} &times; ${i.quantity}</td><td style="padding:6px 0;text-align:right">${rands(i.line_total)}</td></tr>`).join("");
  return `<div style="font-family:Arial,sans-serif;max-width:560px;margin:auto;color:#1d2433">
${testMode ? '<p style="background:#fff4d6;padding:10px;border-radius:6px"><b>TEST ORDER</b> - no real payment was taken.</p>' : ""}
<h2 style="margin-bottom:4px">Thank you, ${esc(ctx.customer.first_name || "")}!</h2>
<p>Your payment was received and order <b>${esc(order.order_number)}</b> is confirmed.</p>
<table style="width:100%;border-collapse:collapse;border-top:1px solid #e4e7ec;border-bottom:1px solid #e4e7ec">${rows}
<tr><td style="padding:6px 0">Delivery</td><td style="padding:6px 0;text-align:right">${Number(order.shipping_total) ? rands(order.shipping_total) : "FREE"}</td></tr>
<tr><td style="padding:8px 0"><b>Total paid</b></td><td style="padding:8px 0;text-align:right"><b>${rands(order.total)}</b></td></tr></table>
<p><b>Delivering to:</b><br>${addressLines(order.shipping_address).map(esc).join("<br>")}</p>
<p>We'll email you again as soon as your order ships. Questions? Just reply to this email.</p>
<p>${esc(ctx.storeName)}</p></div>`;
}

function orderPackHtml(ctx, order, testMode) {
  const rows = ctx.items.map((i) => `<tr><td style="padding:6px;border:1px solid #e4e7ec;font-family:monospace">${esc(i.sku)}</td><td style="padding:6px;border:1px solid #e4e7ec">${esc(i.product_name)}</td><td style="padding:6px;border:1px solid #e4e7ec;text-align:center">${i.quantity}</td><td style="padding:6px;border:1px solid #e4e7ec;text-align:right">${rands(i.wholesale_unit_price)}</td></tr>`).join("");
  const a = order.shipping_address || {};
  return `<div style="font-family:Arial,sans-serif;max-width:640px;margin:auto;color:#1d2433">
${testMode ? '<p style="background:#fff4d6;padding:10px;border-radius:6px"><b>TEST ORDER</b> - Stitch test mode. Do NOT place this with SMD.</p>' : ""}
<h2>Place with ${esc(ctx.supplier?.name || "supplier")}: ${esc(order.order_number)}</h2>
<p>Customer paid <b>${rands(order.total)}</b>. Place this order on the SMD portal as a dropship to the customer's address below, then record the SMD order number in the GiftingGuru admin.</p>
<table style="width:100%;border-collapse:collapse"><tr style="background:#f5f6f8"><th style="padding:6px;border:1px solid #e4e7ec;text-align:left">SKU</th><th style="padding:6px;border:1px solid #e4e7ec;text-align:left">Product</th><th style="padding:6px;border:1px solid #e4e7ec">Qty</th><th style="padding:6px;border:1px solid #e4e7ec;text-align:right">SMD unit (ex VAT)</th></tr>${rows}</table>
<p>Expected SMD cost: <b>${rands(ctx.supplierCostExVat)}</b> ex VAT / <b>${rands(ctx.supplierCostInclVat)}</b> incl VAT, plus SMD delivery.</p>
<h3 style="margin-bottom:4px">Deliver to</h3>
<p style="margin-top:0">${esc(a.recipient)}<br>${esc(ctx.customer.phone)}<br>${esc(a.line1)}${a.line2 ? "<br>" + esc(a.line2) : ""}<br>${esc(a.suburb)}${a.suburb ? ", " : ""}${esc(a.city)}<br>${esc(a.province)} ${esc(a.postalCode)}</p>
<p><a href="https://www.giftingguru.co.za/admin" style="background:#1d2433;color:#fff;padding:10px 16px;border-radius:6px;text-decoration:none">Open admin to record SMD order</a> &nbsp; <a href="${esc((ctx.supplier?.base_url || "https://za.smdtechnologies.com") + "/account/login")}">SMD portal</a></p></div>`;
}

const SMD_ORDER_FUNCTION = "https://xvzupsflasjdejgkcgrt.supabase.co/functions/v1/smd-order";

// Channel adapters. Each returns { status, reference? } for the supplier order.
const channels = {
  // Places the order on the SMD portal automatically (EFT checkout). Runs in the background in
  // Supabase; the result comes back to /api/fulfilment/smd-placed, which issues the purchase order.
  async smd_auto(db, ctx, order, supplierOrder, testMode) {
    if (testMode) return channels.manual(db, ctx, order, supplierOrder, testMode);
    try {
      if (!process.env.SMD_ORDER_TOKEN) throw new Error("SMD_ORDER_TOKEN missing");
      const response = await fetch(SMD_ORDER_FUNCTION, {
        method: "POST",
        headers: { "content-type": "application/json", "x-order-token": process.env.SMD_ORDER_TOKEN },
        body: JSON.stringify({ orderId: order.id }),
      });
      if (response.status !== 202) throw new Error("SMD order bot returned " + response.status + ": " + (await response.text()).slice(0, 200));
      return { status: "pending", event: "smd_auto_order_started" };
    } catch (error) {
      await logEvent(db, { order, supplierOrderId: supplierOrder.id, type: "smd_auto_order_started", status: "failed", details: { error: error.message } });
      const result = await channels.manual(db, ctx, order, supplierOrder, testMode, "Automatic SMD ordering could not start: " + error.message);
      return result;
    }
  },
  async manual(db, ctx, order, supplierOrder, testMode, reason) {
    await sendEmail({
      to: ctx.notify,
      subject: (testMode ? "[TEST] " : "") + (reason ? "ACTION NEEDED - " : "") + "Place SMD order: " + order.order_number + " (" + rands(order.total) + ")",
      html: (reason ? `<p style="font-family:Arial,sans-serif;max-width:640px;margin:auto;background:#fde8e8;padding:10px;border-radius:6px"><b>Not placed automatically:</b> ${esc(reason)}</p>` : "") + orderPackHtml(ctx, order, testMode),
      idempotencyKey: "order-pack-" + supplierOrder.id + (reason ? "-r" : ""),
    });
    return { status: "pending", event: "order_pack_sent" };
  },
};

export async function onOrderPaid(db, order, { testMode = false } = {}) {
  let supplierOrderId = null;
  try {
    const ctx = await loadContext(db, order);
    if (!ctx.supplier) throw new Error("SMD supplier record missing");

    const { data: supplierOrder, error } = await db
      .from("supplier_orders")
      .upsert({
        store_id: order.store_id,
        order_id: order.id,
        supplier_id: ctx.supplier.id,
        status: "pending",
        expected_total: ctx.supplierCostInclVat,
        idempotency_key: "order:" + order.id,
        raw_status: { channel: ctx.channel, payment_method: ctx.settings.payment_method || "manual", test: testMode },
      }, { onConflict: "idempotency_key", ignoreDuplicates: true })
      .select("id,status")
      .maybeSingle();
    if (error) throw error;
    if (!supplierOrder) return; // already handled by a concurrent call
    supplierOrderId = supplierOrder.id;

    await logEvent(db, { order, supplierOrderId, type: "payment_confirmed", status: "ok", details: { total: order.total, test: testMode } });
    // One purchase event per order (unique dedupe_key), with the campaign that brought the customer.
    await db.from("analytics_events").upsert({
      event: "purchase", value: Number(order.total), order_id: order.id, dedupe_key: "purchase:" + order.id,
      attribution: order.attribution || null, path: "/checkout", data: { order_number: order.order_number, test: testMode },
    }, { onConflict: "dedupe_key", ignoreDuplicates: true });

    try {
      await sendEmail({
        to: [ctx.customer.email],
        subject: (testMode ? "[TEST] " : "") + "Order confirmed: " + order.order_number,
        html: customerConfirmationHtml(ctx, order, testMode),
        replyTo: ctx.supportEmail,
        idempotencyKey: "order-confirm-" + order.id,
      });
      await logEvent(db, { order, supplierOrderId, type: "customer_confirmation_sent", status: "ok" });
    } catch (mailError) {
      await logEvent(db, { order, supplierOrderId, type: "customer_confirmation_sent", status: "failed", details: { error: mailError.message } });
    }

    const channel = channels[ctx.channel] || channels.manual;
    const result = await channel(db, ctx, order, supplierOrder, testMode);
    await logEvent(db, { order, supplierOrderId, type: result.event, status: "ok", details: { channel: ctx.channel } });
    await db.from("orders").update({ status: "supplier_ready", updated_at: new Date().toISOString() }).eq("id", order.id).eq("status", "paid");
  } catch (err) {
    console.error("fulfilment failed", order.order_number, err?.message);
    await logEvent(db, { order, supplierOrderId, type: "fulfilment_error", status: "failed", details: { error: err?.message } }).catch(() => {});
  }
}

// Records what SMD gave us at checkout. Shared by the admin (manual) and the automated
// SMD checkout channel, so both end in the same purchase order step.
export async function recordSmdOrder(db, { order, supplierOrder, smdOrderNumber, paymentReference, smdTotal, actor }) {
  const now = new Date().toISOString();
  const raw = { ...(supplierOrder.raw_status || {}), payment_reference: String(paymentReference).trim().toUpperCase(), smd_total: Math.round(Number(smdTotal) * 100) / 100 };
  await db.from("supplier_orders").update({ status: "submitted", supplier_order_reference: smdOrderNumber, payment_reference: raw.payment_reference, quoted_total: raw.smd_total, raw_status: raw, updated_at: now }).eq("id", supplierOrder.id);
  await db.from("orders").update({ status: "supplier_ordered", supplier_order_reference: smdOrderNumber, updated_at: now }).eq("id", order.id);
  await logEvent(db, { order, supplierOrderId: supplierOrder.id, type: "supplier_order_placed", status: "ok", details: { supplierReference: smdOrderNumber, paymentReference: raw.payment_reference, smdTotal: raw.smd_total, actor } });
  supplierOrder.raw_status = raw;
}

// SMD's total includes its delivery charge, so it should sit at or a little above our
// expected incl-VAT cost. Anything outside this band is flagged before anyone pays.
const MAX_SMD_DELIVERY = 350;

export function checkSmdTotal(expected, actual) {
  const diff = Math.round((Number(actual) - Number(expected)) * 100) / 100;
  if (!Number(expected)) return { ok: true, diff, note: "No expected cost on record to compare against." };
  if (diff < -0.5) return { ok: false, diff, note: `SMD total is ${poRands(-diff)} LESS than expected. Check prices before paying.` };
  if (diff > MAX_SMD_DELIVERY) return { ok: false, diff, note: `SMD total is ${poRands(diff)} more than expected item cost - more than normal delivery. Check before paying.` };
  return { ok: true, diff, note: diff > 0 ? `Includes ${poRands(diff)} delivery / supplier charges.` : "Matches expected cost." };
}

async function loadPurchaseOrderInputs(db, orderId) {
  const { data: order } = await db.from("orders").select("*").eq("id", orderId).maybeSingle();
  if (!order) throw new Error("Order not found");
  const { data: supplierOrder } = await db.from("supplier_orders").select("*").eq("order_id", orderId).maybeSingle();
  if (!supplierOrder) throw new Error("No supplier order for this order yet");
  const raw = supplierOrder.raw_status || {};
  const smdOrderNumber = supplierOrder.supplier_order_reference || order.supplier_order_reference;
  if (!smdOrderNumber || !raw.payment_reference || !raw.smd_total) throw new Error("SMD order number, payment reference and SMD total are needed for a purchase order");
  const ctx = await loadContext(db, order);
  const { data: store } = await db.from("stores").select("vat_pct").eq("id", order.store_id).maybeSingle();
  return { order, supplierOrder, raw, ctx, smdOrderNumber, vatPct: Number(store?.vat_pct ?? 15) };
}

// Builds the PCA purchase order PDF for an SMD order. Used by the admin download route,
// and by any channel (manual today, automated SMD checkout later) once SMD has given us
// its order number, payment reference and total.
export async function purchaseOrderFor(db, orderId) {
  const { order, raw, ctx, smdOrderNumber, vatPct } = await loadPurchaseOrderInputs(db, orderId);
  return buildPurchaseOrder({
    order, items: ctx.items, smdOrderNumber, paymentReference: raw.payment_reference, smdTotal: raw.smd_total,
    vatPct, issuedAt: raw.po_issued_at ? new Date(raw.po_issued_at) : new Date(),
  });
}

// Emails the purchase order with everything needed for the Stitch "Pay vendor" payout.
// When Stitch gives us a payouts API, this is where the payout request gets created instead.
export async function issuePurchaseOrder(db, orderId, { actor } = {}) {
  const { order, supplierOrder, raw, ctx, smdOrderNumber } = await loadPurchaseOrderInputs(db, orderId);
  const testMode = Boolean(raw.test);
  const issuedAt = raw.po_issued_at || new Date().toISOString();
  if (!raw.po_issued_at) {
    await db.from("supplier_orders").update({ raw_status: { ...raw, po_issued_at: issuedAt } }).eq("id", supplierOrder.id);
    raw.po_issued_at = issuedAt;
  }
  const po = await purchaseOrderFor(db, orderId);
  const check = checkSmdTotal(supplierOrder.expected_total, raw.smd_total);
  const row = (k, v) => `<tr><td style="padding:4px 12px 4px 0;color:#667085">${esc(k)}</td><td style="padding:4px 0"><b>${esc(v)}</b></td></tr>`;
  await sendEmail({
    to: ctx.notify,
    subject: (testMode ? "[TEST] " : "") + (raw.smd_bank_matches === false ? "CHECK BANK DETAILS - " : "") + (check.ok ? "" : "CHECK AMOUNT - ") + `Pay SMD ${poRands(raw.smd_total)} - ${po.number} (${smdOrderNumber})`,
    html: `<div style="font-family:Arial,sans-serif;max-width:600px;margin:auto;color:#1d2433">
${testMode ? '<p style="background:#fff4d6;padding:10px;border-radius:6px"><b>TEST ORDER</b> - do not pay.</p>' : ""}
${check.ok ? "" : `<p style="background:#fde8e8;padding:10px;border-radius:6px"><b>Amount check failed:</b> ${esc(check.note)}</p>`}
${raw.smd_bank_matches === false ? `<p style="background:#fde8e8;padding:10px;border-radius:6px"><b>Bank details differ:</b> SMD's confirmation page showed account ${esc(raw.smd_bank_account_seen)}, not the saved ${esc(SMD_BENEFICIARY.account)}. Do NOT pay until you have confirmed with SMD by phone.</p>` : ""}
<h2 style="margin-bottom:4px">Purchase order ${esc(po.number)}</h2>
<p style="margin-top:0">For GiftingGuru order <b>${esc(order.order_number)}</b>, placed with SMD as <b>${esc(smdOrderNumber)}</b>.</p>
<p>Upload the attached PDF in Stitch Express &rarr; Payouts &rarr; Upload an invoice, with:</p>
<table style="border-collapse:collapse">${row("Beneficiary", SMD_BENEFICIARY.name + " (saved)")}${row("Amount", poRands(raw.smd_total))}${row("Invoice number", raw.payment_reference)}${row("Own reference", smdOrderNumber)}${row("Document type", "Other")}</table>
<p style="color:#667085">Expected SMD cost was ${esc(poRands(supplierOrder.expected_total))} incl VAT. ${esc(check.note)}</p>
<p style="color:#667085">Only pay the saved SMD beneficiary (${esc(SMD_BENEFICIARY.bank)} ${esc(SMD_BENEFICIARY.account)}). If an SMD page ever shows different bank details, stop and check with SMD first.</p></div>`,
    attachments: [{ filename: po.filename, content: Buffer.from(po.bytes).toString("base64") }],
    idempotencyKey: "po-" + supplierOrder.id + "-" + raw.payment_reference,
  });
  await logEvent(db, { order, supplierOrderId: supplierOrder.id, type: "purchase_order_issued", status: check.ok ? "ok" : "check_amount", details: { po: po.number, smdOrderNumber, paymentReference: raw.payment_reference, smdTotal: raw.smd_total, diff: check.diff, actor } });
  return { po: po.number, amountCheck: check };
}

// Called from the admin when the reseller records progress with SMD.
export async function recordSupplierProgress(db, { orderId, action, supplierReference, paymentReference, smdTotal, trackingNumber, courier, actor }) {
  const { data: order } = await db.from("orders").select("*").eq("id", orderId).maybeSingle();
  if (!order) throw new Error("Order not found");
  const { data: supplierOrder } = await db.from("supplier_orders").select("*").eq("order_id", orderId).maybeSingle();
  if (!supplierOrder) throw new Error("No supplier order for this order yet");
  const testMode = Boolean(supplierOrder.raw_status?.test);
  const now = new Date().toISOString();
  const { data: customer } = await db.from("customers").select("email,first_name").eq("id", order.customer_id).maybeSingle();

  if (action === "ordered") {
    if (!supplierReference) throw new Error("SMD order number is required");
    const total = Number(String(smdTotal || "").replace(/[^\d.]/g, ""));
    if (!paymentReference) throw new Error("SMD payment reference is required");
    if (!(total > 0)) throw new Error("SMD total is required");
    await recordSmdOrder(db, { order, supplierOrder, smdOrderNumber: supplierReference, paymentReference, smdTotal: total, actor });
    try {
      return { status: "supplier_ordered", ...(await issuePurchaseOrder(db, orderId, { actor })) };
    } catch (poError) {
      await logEvent(db, { order, supplierOrderId: supplierOrder.id, type: "purchase_order_issued", status: "failed", details: { error: poError.message, actor } });
      return { status: "supplier_ordered", warning: "SMD order saved, but the purchase order email failed: " + poError.message + ". Use Resend PO." };
    }
  }

  if (action === "packing") {
    if (!customer?.email) throw new Error("No customer email on this order");
    if (!["paid", "supplier_ready", "supplier_ordered"].includes(order.status)) throw new Error("Packing update only applies before the order ships");
    const { data: prior } = await db.from("fulfilment_events").select("created_at").eq("order_id", orderId).eq("event_type", "customer_packing_sent").eq("status", "ok").limit(1);
    if (prior?.length) return { status: order.status, packing: "already", message: "Packing update was already emailed to " + customer.email + " on " + new Date(prior[0].created_at).toLocaleString("en-ZA", { timeZone: "Africa/Johannesburg" }) + "." };
    const { data: items } = await db.from("order_items").select("product_name,quantity").eq("order_id", orderId);
    const list = (items || []).map((i) => `<li>${esc(i.product_name)}${i.quantity > 1 ? " &times; " + i.quantity : ""}</li>`).join("");
    await sendEmail({
      to: [customer.email],
      from: CUSTOMER_FROM,
      subject: (testMode ? "[TEST] " : "") + "Your GiftingGuru order " + order.order_number + " is being packed",
      html: `<div style="font-family:Arial,sans-serif;max-width:560px;margin:auto;color:#1d2433"><h2 style="margin-bottom:4px">Hi ${esc(customer.first_name || "there")},</h2>
<p>Thanks for shopping with GiftingGuru. Your order <b>${esc(order.order_number)}</b> is now being packed and prepared for dispatch.</p>
${list ? `<ul style="padding-left:18px">${list}</ul>` : ""}
<p>We'll email your tracking details as soon as it ships. If you have any questions, just reply to this email.</p>
<p>Warm regards,<br>The GiftingGuru Team</p></div>`,
      replyTo: "hello@giftingguru.co.za",
      idempotencyKey: "order-packing-" + order.id,
    });
    await logEvent(db, { order, supplierOrderId: supplierOrder.id, type: "customer_packing_sent", status: "ok", details: { to: customer.email, actor } });
    return { status: order.status, packing: "sent", message: "Packing update emailed to " + customer.email + "." };
  }

  if (action === "resend_po") {
    return { status: order.status, ...(await issuePurchaseOrder(db, orderId, { actor })) };
  }

  if (action === "shipped") {
    await db.from("supplier_orders").update({ status: "shipped", raw_status: { ...(supplierOrder.raw_status || {}), trackingNumber, courier }, updated_at: now }).eq("id", supplierOrder.id);
    await db.from("orders").update({ status: "shipped", updated_at: now }).eq("id", orderId);
    await logEvent(db, { order, supplierOrderId: supplierOrder.id, type: "shipped", status: "ok", details: { trackingNumber, courier, actor } });
    if (customer?.email) {
      await sendEmail({
        to: [customer.email],
        subject: (testMode ? "[TEST] " : "") + "Your order " + order.order_number + " is on its way",
        html: `<div style="font-family:Arial,sans-serif;max-width:560px;margin:auto;color:#1d2433"><h2>Good news, ${esc(customer.first_name || "")}!</h2><p>Order <b>${esc(order.order_number)}</b> has shipped.</p>${trackingNumber ? `<p>${esc(courier || "Courier")} tracking number: <b>${esc(trackingNumber)}</b></p>` : ""}<p>Delivery usually takes 2 to 5 working days. Reply to this email if you need anything.</p><p>GiftingGuru</p></div>`,
        replyTo: "hello@giftingguru.co.za",
        idempotencyKey: "order-shipped-" + order.id,
      }).catch((e) => logEvent(db, { order, supplierOrderId: supplierOrder.id, type: "shipping_email", status: "failed", details: { error: e.message } }));
    }
    return { status: "shipped" };
  }

  throw new Error("Unknown action");
}

// Result of the automated SMD checkout (smd-order edge function).
export async function handleSmdAutoResult(db, { orderId, placed, submitted, error }) {
  const { data: order } = await db.from("orders").select("*").eq("id", orderId).maybeSingle();
  if (!order) throw new Error("Order not found");
  const { data: supplierOrder } = await db.from("supplier_orders").select("*").eq("order_id", orderId).maybeSingle();
  if (!supplierOrder) throw new Error("No supplier order");
  const ctx = await loadContext(db, order);

  if (placed) return issuePurchaseOrder(db, orderId, { actor: "smd-order bot" });

  if (submitted) {
    // The order may exist at SMD. Never re-place it; get a human to look.
    await sendEmail({
      to: ctx.notify,
      subject: "CHECK SMD NOW - " + order.order_number + " may have been placed",
      html: `<div style="font-family:Arial,sans-serif;max-width:600px;margin:auto;color:#1d2433"><h2>Check SMD order history</h2>
<p>The order bot submitted GiftingGuru order <b>${esc(order.order_number)}</b> to SMD but could not confirm the result:</p><p style="background:#fde8e8;padding:10px;border-radius:6px">${esc(error || "Unknown error")}</p>
<p>Open <a href="https://za.smdtechnologies.com/account/orders">SMD order history</a>. If the order is there (its PO number is ${esc(order.order_number)}), record its SMD order number, payment reference and total in the <a href="https://www.giftingguru.co.za/admin">GiftingGuru admin</a> and the purchase order will be emailed. Do not place it again.</p></div>`,
      idempotencyKey: "smd-check-" + supplierOrder.id,
    });
    return { alerted: true };
  }

  // Nothing was submitted: fall back to the manual order pack, with the reason.
  await channels.manual(db, ctx, order, supplierOrder, Boolean(supplierOrder.raw_status?.test), error || "Unknown error");
  return { fallback: "manual" };
}
