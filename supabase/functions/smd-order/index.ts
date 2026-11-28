import { createClient } from "npm:@supabase/supabase-js@2.57.4";

// smd-order: places a paid GiftingGuru order on the SMD Technologies reseller portal
// (za.smdtechnologies.com, Storefront platform) as a dropship to the customer, checks out
// with EFT, and records SMD's order number, payment reference and total. GiftingGuru then
// turns that into a PCA purchase order for the Stitch vendor payout.
//
// Safety rules:
//  - an order is claimed atomically before anything touches SMD, so it is never placed twice
//  - nothing is submitted if any item, quantity or price differs from what the customer paid for
//  - once /createorder has been called, the order is never retried automatically
//  - dryRun does everything except /createorder, then empties the cart

const BASE = "https://za.smdtechnologies.com";
const EFT = "Storefront.Extensibility.Payment.EFT.Payment";
const SAVED_SMD_ACCOUNT = "62080070677";
const PRICE_TOLERANCE_PCT = 3;       // SMD ex-VAT subtotal may differ from our record by up to 3%...
const PRICE_TOLERANCE_MIN = 2;       // ...or R2, whichever is larger
const MAX_SHIPPING_INCL = 400;       // refuse quotes above this

const CALLBACK = Deno.env.get("GG_FULFILMENT_CALLBACK") || "https://www.giftingguru.co.za/api/fulfilment/smd-placed";

type Jar = Map<string, string>;
const jarHeader = (jar: Jar) => [...jar].map(([k, v]) => k + "=" + v).join("; ");
function absorb(jar: Jar, h: Headers) {
  for (const c of ((h as any).getSetCookie?.() || []) as string[]) {
    const pair = c.split(";")[0]; const i = pair.indexOf("=");
    if (i > 0) jar.set(pair.slice(0, i), pair.slice(i + 1));
  }
}

class Smd {
  jar: Jar = new Map();
  async req(path: string, init: { method?: string; form?: Record<string, string>; json?: unknown; html?: boolean } = {}) {
    const headers: Record<string, string> = { accept: init.html ? "text/html" : "application/json" };
    if (this.jar.size) headers.cookie = jarHeader(this.jar);
    if (!init.html) headers["x-requested-with"] = "XMLHttpRequest";
    let body: BodyInit | undefined;
    if (init.form) { headers["content-type"] = "application/x-www-form-urlencoded; charset=UTF-8"; body = new URLSearchParams(init.form); }
    if (init.json !== undefined) { headers["content-type"] = "application/json"; body = JSON.stringify(init.json); }
    const r = await fetch(path.startsWith("http") ? path : BASE + path, { method: init.method || "GET", headers, body, redirect: "manual" });
    absorb(this.jar, r.headers);
    return r;
  }
  async json(path: string, init: Parameters<Smd["req"]>[1] = {}) {
    const r = await this.req(path, init);
    const text = await r.text();
    if (r.status === 204) return null;
    if (r.status >= 300) throw new Error(`SMD ${init.method || "GET"} ${path} returned ${r.status}`);
    try { return JSON.parse(text); } catch { throw new Error(`SMD ${path} did not return JSON`); }
  }
  async login(user: string, pass: string) {
    const a = await this.req("/account/login", { html: true });
    const html = await a.text();
    const token = (html.match(/name="__RequestVerificationToken"[^>]*value="([^"]+)"/i) || [])[1] || "";
    const form: Record<string, string> = { Email: user, Password: pass };
    if (token) form.__RequestVerificationToken = token;
    const b = await this.req("/account/login", { method: "POST", form, html: true });
    await b.text();
    const loc = b.headers.get("location") || "";
    if (!(b.status >= 300 && b.status < 400) || loc.toLowerCase().includes("/account/login")) throw new Error("SMD login failed");
  }
}

const round2 = (n: number) => Math.round(n * 100) / 100;
const strip = (html: string) => html.replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
function money(s?: string | null) { if (!s) return null; const n = Number(s.replace(/[\s,]/g, "")); return Number.isFinite(n) ? n : null; }

// Reads the "Thank you! Your order was placed successfully" page.
function parseConfirmation(html: string) {
  const text = strip(html);
  const orderNumber = (text.match(/order number is\s*(ORD\d+)/i) || text.match(/\b(ORD\d{5,})\b/) || [])[1] || null;
  const reference = (text.match(/with reference\s*([A-Z0-9]{5,16})\b/i) || [])[1] || null;
  const total = money((text.match(/Total\s*:?\s*R\s?([\d\s,]+\.\d{2})/i) || [])[1]);
  const account = ((text.match(/Account Number\s*:?\s*([\d ]{6,20})/i) || [])[1] || "").replace(/\s/g, "") || null;
  const bank = (text.match(/Bank Name\s*:?\s*([A-Za-z0-9 ]{3,40}?)\s+(?:Account|Branch)/i) || [])[1] || null;
  const branch = ((text.match(/Branch Code\s*:?\s*(\d{4,8})/i) || [])[1]) || null;
  return { orderNumber, reference: reference ? reference.toUpperCase() : null, total, account, bank, branch, excerpt: text.slice(0, 1500) };
}

function splitName(full: string, fallbackFirst = "", fallbackLast = "") {
  const parts = String(full || "").trim().split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return { first: parts.slice(0, -1).join(" "), last: parts[parts.length - 1] };
  return { first: parts[0] || fallbackFirst || "Customer", last: fallbackLast || "-" };
}

async function placeOrder(sb: any, orderId: string, opts: { dryRun: boolean }) {
  const log = async (supplierOrderId: string | null, order: any, type: string, status: string, details: Record<string, unknown>) => {
    await sb.from("fulfilment_events").insert({ store_id: order?.store_id, order_id: orderId, supplier_order_id: supplierOrderId, event_type: type, status, details });
  };

  const { data: order } = await sb.from("orders").select("*").eq("id", orderId).maybeSingle();
  if (!order) throw new Error("Order not found");
  if (order.payment_status !== "paid" && !opts.dryRun) throw new Error("Order is not paid");
  const { data: supplierOrder } = await sb.from("supplier_orders").select("*").eq("order_id", orderId).maybeSingle();
  if (!supplierOrder) throw new Error("No supplier order row");
  if (supplierOrder.raw_status?.test && !opts.dryRun) throw new Error("Test-mode order: not placing with SMD");

  if (!opts.dryRun) {
    const { data: claimed, error } = await sb.rpc("claim_smd_auto_order", { p_supplier_order_id: supplierOrder.id, p_force: false });
    if (error) throw error;
    if (!claimed) return { skipped: true, reason: "Already placed or in progress" };
  }

  const setAuto = async (patch: Record<string, unknown>, columns: Record<string, unknown> = {}) => {
    const { data: fresh } = await sb.from("supplier_orders").select("raw_status").eq("id", supplierOrder.id).maybeSingle();
    await sb.from("supplier_orders").update({ raw_status: { ...(fresh?.raw_status || {}), ...patch }, updated_at: new Date().toISOString(), ...columns }).eq("id", supplierOrder.id);
  };

  let submitted = false;
  try {
    const [{ data: items }, { data: customer }] = await Promise.all([
      sb.from("order_items").select("sku,product_name,quantity,wholesale_unit_price").eq("order_id", orderId),
      sb.from("customers").select("email,first_name,last_name,phone").eq("id", order.customer_id).maybeSingle(),
    ]);
    if (!items?.length) throw new Error("Order has no items");
    const { data: products } = await sb.from("products").select("sku,supplier_product_id").in("sku", items.map((i: any) => i.sku)).eq("supplier_id", supplierOrder.supplier_id);
    const idBySku = new Map((products || []).map((p: any) => [String(p.sku).toUpperCase(), String(p.supplier_product_id)]));
    const lines = items.map((i: any) => ({ sku: String(i.sku).toUpperCase(), qty: Number(i.quantity), unit: Number(i.wholesale_unit_price || 0), productId: idBySku.get(String(i.sku).toUpperCase()) }));
    const missing = lines.filter((l: any) => !l.productId).map((l: any) => l.sku);
    if (missing.length) throw new Error("No SMD product id for " + missing.join(", "));
    const expectedExVat = round2(lines.reduce((s: number, l: any) => s + l.unit * l.qty, 0));

    const { data: creds, error: credErr } = await sb.rpc("get_smd_credentials");
    if (credErr) throw credErr;
    const user = creds?.[0]?.username, pass = creds?.[0]?.password;
    if (!user || !pass) throw new Error("SMD credentials not stored");

    const smd = new Smd();
    await smd.login(user, pass);

    // Start from an empty cart.
    const existing = await smd.json("/ajax/cart/get-cart");
    for (const it of existing?.Items || []) await smd.json("/ajax/cart/remove-item?id=" + it.ItemId, { method: "DELETE" });

    for (const l of lines) {
      const r = await smd.json("/add-to-cart", { method: "POST", form: { productId: l.productId!, qty: String(l.qty) } });
      if (!r?.success) throw new Error(`SMD would not add ${l.sku} x${l.qty} to cart (out of stock?)`);
    }

    // The cart must match the order exactly before we go any further.
    const cart = await smd.json("/ajax/cart/get-cart");
    const inCart = new Map<string, number>();
    for (const it of cart?.Items || []) inCart.set(String(it.Sku).toUpperCase(), (inCart.get(String(it.Sku).toUpperCase()) || 0) + Number(it.Qty));
    for (const l of lines) if (inCart.get(l.sku) !== l.qty) throw new Error(`Cart mismatch for ${l.sku}: wanted ${l.qty}, SMD has ${inCart.get(l.sku) || 0}`);
    if (inCart.size !== new Set(lines.map((l: any) => l.sku)).size) throw new Error("Cart has unexpected extra items");
    const cartExVat = round2(Number(cart.SubTotal));
    const tolerance = Math.max(PRICE_TOLERANCE_MIN, expectedExVat * PRICE_TOLERANCE_PCT / 100);
    if (Math.abs(cartExVat - expectedExVat) > tolerance) throw new Error(`SMD price changed: cart R${cartExVat} ex VAT vs expected R${expectedExVat}`);

    // Contact details: our reseller account, with the GiftingGuru order number as SMD's PO number.
    const profile = await smd.json("/ajax/profile");
    const contact = await smd.json("/ajax/checkout/set-contact-details", { method: "POST", form: { CompanyName: profile?.Name || "Private Client Services", Email: profile?.Email || "eben@privateclients.co.za", PurchaseOrderNumber: order.order_number, CustomerTax: "" } });
    if (!contact?.Success) throw new Error("SMD rejected contact details: " + (contact?.Warnings || []).join("; "));

    // Once-off delivery address: the GiftingGuru customer (dropship).
    const a = order.shipping_address || {};
    const name = splitName(a.recipient, customer?.first_name, customer?.last_name);
    const address = {
      Personal: "true", Label: "OnceOff",
      Address1: String(a.line1 || "").slice(0, 100), Address2: String(a.line2 || "").slice(0, 100), Address3: String(a.suburb || "").slice(0, 100),
      City: String(a.city || ""), PostalCode: String(a.postalCode || ""), Region: String(a.province || ""), CountryId: 1,
      FirstName: name.first, LastName: name.last, Company: "", VatNr: "",
      Phone: String(customer?.phone || a.phone || "").replace(/[^\d+]/g, ""), Email: profile?.Email || "eben@privateclients.co.za",
      Latitude: null, Longitude: null,
    };
    if (!address.Address1 || !address.City || !address.PostalCode) throw new Error("Customer address incomplete");
    const setAddr = await smd.json("/ajax/checkout/set-delivery-address", { method: "POST", json: address });
    if (!setAddr?.Success) throw new Error("SMD rejected delivery address: " + (setAddr?.Warnings || []).join("; "));

    const ship = await smd.json("/ajax/checkout/get-shipping-options");
    const quotes = (ship?.Quotes || []).slice().sort((x: any, y: any) => Number(x.Quote) - Number(y.Quote));
    if (!ship?.ShippingAvailable || !quotes.length) throw new Error("SMD cannot ship to this address: " + strip(String(ship?.Message || "")));
    const quote = quotes[0];
    if (Number(quote.Quote) * 1.15 > MAX_SHIPPING_INCL) throw new Error(`SMD shipping quote too high: R${quote.Quote} ex VAT`);
    const setShip = await smd.json("/ajax/checkout/set-shipping-option", { method: "POST", json: { ShippingSystemName: quote.SystemName, Service: quote.Option, Quote: quote.QuoteRef } });
    if (setShip && setShip.Success === false) throw new Error("SMD rejected shipping option: " + (setShip.Warnings || []).join("; "));

    const payOpts = await smd.json("/ajax/checkout/get-payment-options");
    if (!(payOpts || []).some((p: any) => p.SystemName === EFT)) throw new Error("EFT is not offered by SMD for this checkout");

    const finalCart = await smd.json("/ajax/cart/get-cart");
    const checkoutPage = await (await smd.req("/checkout/details", { html: true })).text();
    const antiForgery = (checkoutPage.match(/name="__RequestVerificationToken"[^>]*value="([^"]+)"/i) || [])[1] || "";
    const summary = { cartId: finalCart?.CartId, subTotalExVat: round2(Number(finalCart?.SubTotal)), cartTotal: round2(Number(finalCart?.Total)), expectedExVat, shipping: { option: quote.Option, quoteExVat: Number(quote.Quote) }, address: { ...address, Phone: address.Phone ? "***" + address.Phone.slice(-3) : "" } };

    if (opts.dryRun) {
      for (const it of finalCart?.Items || []) await smd.json("/ajax/cart/remove-item?id=" + it.ItemId, { method: "DELETE" });
      return { dryRun: true, wouldSubmit: true, ...summary };
    }

    // Point of no return: after this the order exists at SMD, so it is never retried automatically.
    await setAuto({ auto: "submitting", auto_cart: summary });
    submitted = true;
    const form: Record<string, string> = { Checksum: String(finalCart.Checksum), PaymentMethodName: EFT };
    if (antiForgery) form.__RequestVerificationToken = antiForgery;
    let res = await smd.req("/createorder", { method: "POST", form, html: true });
    let html = await res.text();
    for (let hop = 0; hop < 4 && res.status >= 300 && res.status < 400; hop++) {
      const loc = res.headers.get("location") || "";
      if (!loc) break;
      res = await smd.req(loc.replace(/^http:\/\//, "https://"), { html: true });
      html = await res.text();
    }
    const conf = parseConfirmation(html);
    if (!conf.orderNumber || !conf.reference || !conf.total) {
      await setAuto({ auto: "submitted_unparsed", smd_confirmation: conf });
      throw new Error("Order was submitted to SMD but the confirmation page could not be read. Check SMD order history before doing anything else.");
    }
    const bankOk = !conf.account || conf.account === SAVED_SMD_ACCOUNT;
    await setAuto(
      { auto: "placed", payment_reference: conf.reference, smd_total: conf.total, smd_bank_account_seen: conf.account, smd_bank_matches: bankOk, smd_confirmation: conf },
      { status: "submitted", supplier_order_reference: conf.orderNumber, payment_reference: conf.reference, quoted_total: conf.total },
    );
    await sb.from("orders").update({ status: "supplier_ordered", supplier_order_reference: conf.orderNumber, updated_at: new Date().toISOString() }).eq("id", orderId);
    await log(supplierOrder.id, order, "supplier_order_placed", bankOk ? "ok" : "check_bank_details", { auto: true, smdOrderNumber: conf.orderNumber, paymentReference: conf.reference, smdTotal: conf.total, bankAccountSeen: conf.account });
    return { placed: true, smdOrderNumber: conf.orderNumber, paymentReference: conf.reference, smdTotal: conf.total, bankOk };
  } catch (err) {
    const message = (err as Error).message || String(err);
    if (!opts.dryRun) {
      await setAuto({ auto: submitted ? "failed_after_submit" : "failed_before_submit", auto_error: message });
      await log(supplierOrder.id, order, "supplier_order_auto_failed", "failed", { error: message, submitted });
    }
    return { placed: false, error: message, submitted };
  }
}

Deno.serve(async (req) => {
  const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
  const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") || "{}").default);
  const { data: TOKEN } = await sb.rpc("get_smd_order_token");
  if (!TOKEN || req.headers.get("x-order-token") !== TOKEN) return json({ error: "Unauthorized" }, 401);
  const body = await req.json().catch(() => ({}));
  const orderId = String(body.orderId || "");
  if (!/^[0-9a-f-]{36}$/i.test(orderId)) return json({ error: "orderId required" }, 400);

  if (body.dryRun) {
    try { return json(await placeOrder(sb, orderId, { dryRun: true })); }
    catch (e) { return json({ dryRun: true, error: (e as Error).message }, 500); }
  }

  // Reply straight away; the checkout runs in the background and reports back via the callback.
  const work = (async () => {
    let result: Record<string, unknown>;
    try { result = await placeOrder(sb, orderId, { dryRun: false }); }
    catch (e) { result = { placed: false, error: (e as Error).message, submitted: false }; }
    if ((result as any).skipped) return;
    await fetch(CALLBACK, { method: "POST", headers: { "content-type": "application/json", "x-order-token": TOKEN }, body: JSON.stringify({ orderId, ...result }) }).catch((e) => console.error("callback failed", e));
  })();
  // @ts-ignore EdgeRuntime is provided by Supabase
  EdgeRuntime.waitUntil(work);
  return json({ accepted: true }, 202);
});
