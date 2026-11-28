import "server-only";

import { PDFDocument, StandardFonts, rgb } from "pdf-lib";

// PCA purchase order for a supplier (SMD) order. Issued by Private Clients Advisory as the
// buyer, so it is honest to upload as the supporting document for a vendor payout.
// It is never styled as, or called, the supplier's invoice.

export const BUYER = {
  name: "Private Clients Advisory (Pty) Ltd",
  reg: "Reg. 2022/746342/07",
  web: "privateclients.co.za",
  email: "eben@privateclients.co.za",
  phone: "084 018 4118",
  signatory: "Ntandokayise Eben Mbhele, Principal",
  trading: "GiftingGuru (giftingguru.co.za)",
};

// SMD's beneficiary as saved in Stitch. Payouts must only ever go to these saved details,
// never to bank details read off an individual order page.
export const SMD_BENEFICIARY = {
  name: "SMD Technologies",
  bank: "FNB Sandton City",
  account: "62080070677",
  branch: "254605",
  type: "Cheque",
  web: "za.smdtechnologies.com",
  email: "storefront@smdtechnologies.com",
};

const INK = rgb(0.067, 0.067, 0.067);
const MUTE = rgb(0.42, 0.42, 0.42);
const LINE = rgb(0.85, 0.85, 0.85);
const ACC = rgb(0.059, 0.165, 0.239);
const WHITE = rgb(1, 1, 1);
const TINT = rgb(0.949, 0.957, 0.965);

export function rands(value) {
  const n = Math.round(Number(value || 0) * 100) / 100;
  const [whole, cents] = n.toFixed(2).split(".");
  return "R" + whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",") + "." + cents;
}

function longDate(d) {
  return d.toLocaleDateString("en-ZA", { day: "numeric", month: "long", year: "numeric", timeZone: "Africa/Johannesburg" });
}

// Standard fonts are WinAnsi only: strip anything they can't draw (emoji, smart quotes, dashes).
function clean(value) {
  return String(value ?? "")
    .replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, "-")
    .replace(/[^\x20-\x7E\xA0-\xFF]/g, "");
}

export function poNumber(order) {
  const suffix = String(order.order_number || order.id || "").split("-").pop().slice(0, 8).toUpperCase();
  const d = new Date(order.created_at || Date.now());
  const ymd = d.toLocaleDateString("en-CA", { timeZone: "Africa/Johannesburg" }).replace(/-/g, "");
  return `PO-${ymd}-${suffix}`;
}

/**
 * @param {object} p
 * @param {object} p.order            GiftingGuru order (order_number, created_at)
 * @param {Array}  p.items            order_items (sku, product_name, quantity, wholesale_unit_price)
 * @param {string} p.smdOrderNumber   e.g. ORD1194119
 * @param {string} p.paymentReference e.g. FU4CAQMB
 * @param {number} p.smdTotal         total SMD asked for, incl VAT and delivery
 * @param {number} p.vatPct
 * @returns {Promise<{bytes: Uint8Array, number: string, filename: string}>}
 */
export async function buildPurchaseOrder({ order, items = [], smdOrderNumber, paymentReference, smdTotal, vatPct = 15, issuedAt = new Date() }) {
  const number = poNumber(order);
  const pdf = await PDFDocument.create();
  pdf.setTitle(`Purchase Order ${number} - ${BUYER.name}`);
  pdf.setAuthor(BUYER.name);
  const page = pdf.addPage([595.28, 841.89]);
  const { width: W, height: H } = page.getSize();
  const reg = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const m = 48;

  const text = (s, x, y, { size = 9.5, font = reg, color = INK } = {}) => page.drawText(clean(s), { x, y, size, font, color });
  const right = (s, x, y, o = {}) => { const f = o.font || reg; const sz = o.size || 9.5; text(s, x - f.widthOfTextAtSize(clean(s), sz), y, o); };
  const centre = (s, x, y, o = {}) => { const f = o.font || reg; const sz = o.size || 9.5; text(s, x - f.widthOfTextAtSize(clean(s), sz) / 2, y, o); };
  const hr = (y) => page.drawLine({ start: { x: m, y }, end: { x: W - m, y }, thickness: 0.7, color: LINE });
  const fit = (s, maxW, sz, f = reg) => { let t = clean(s); while (t.length > 3 && f.widthOfTextAtSize(t, sz) > maxW) t = t.slice(0, -2); return t === clean(s) ? t : t.trimEnd() + "..."; };

  // Header band
  page.drawRectangle({ x: 0, y: H - 110, width: W, height: 110, color: ACC });
  page.drawCircle({ x: m + 22, y: H - 55, size: 22, borderColor: WHITE, borderWidth: 1 });
  centre("P|C", m + 22, H - 60, { size: 13, font: bold, color: WHITE });
  text(BUYER.name, m + 56, H - 50, { size: 14, font: bold, color: WHITE });
  text(`${BUYER.reg}  |  ${BUYER.web}  |  ${BUYER.email}  |  ${BUYER.phone}`, m + 56, H - 65, { size: 8.5, color: WHITE });
  right("PURCHASE ORDER", W - m, H - 50, { size: 17, font: bold, color: WHITE });
  right("Issued by the buyer", W - m, H - 68, { size: 9, color: WHITE });

  // Meta row
  let y = H - 150;
  const kv = (x, k, v, b = false) => { text(k.toUpperCase(), x, y, { size: 8, color: MUTE }); text(v, x, y - 14, { size: 10.5, font: b ? bold : reg }); };
  kv(m, "PO number", number, true);
  kv(m + 150, "PO date", longDate(issuedAt));
  kv(m + 290, "Supplier order no.", smdOrderNumber);
  kv(m + 420, "Payment reference", paymentReference, true);

  // Parties
  y = H - 215;
  hr(y + 12);
  text("SUPPLIER", m, y - 6, { size: 9, font: bold, color: ACC });
  text("BUYER", W / 2 + 10, y - 6, { size: 9, font: bold, color: ACC });
  [SMD_BENEFICIARY.name, SMD_BENEFICIARY.web, SMD_BENEFICIARY.email].forEach((t, i) =>
    text(t, m, y - 22 - i * 14, { size: i ? 9 : 10, font: i ? reg : bold }));
  [BUYER.name, BUYER.reg, `Trading as ${BUYER.trading}`, `${BUYER.email}  |  ${BUYER.phone}`].forEach((t, i) =>
    text(t, W / 2 + 10, y - 22 - i * 14, { size: i ? 9 : 10, font: i ? reg : bold }));

  // Line items
  y = H - 320;
  const colQty = W - m - 190, colUnit = W - m - 100, colAmt = W - m - 8;
  page.drawRectangle({ x: m, y: y - 6, width: W - 2 * m, height: 22, color: TINT });
  text("SKU", m + 8, y + 2, { size: 9, font: bold });
  text("DESCRIPTION", m + 95, y + 2, { size: 9, font: bold });
  right("QTY", colQty, y + 2, { size: 9, font: bold });
  right("UNIT EX VAT", colUnit, y + 2, { size: 9, font: bold });
  right("AMOUNT EX VAT", colAmt, y + 2, { size: 9, font: bold });
  y -= 24;

  let exVat = 0;
  const maxRows = 14;
  items.slice(0, maxRows).forEach((i) => {
    const qty = Number(i.quantity || 0);
    const unit = Number(i.wholesale_unit_price || 0);
    exVat += qty * unit;
    text(fit(i.sku, 80, 8.5), m + 8, y, { size: 8.5 });
    text(fit(i.product_name, colQty - m - 140, 9), m + 95, y, { size: 9 });
    right(String(qty), colQty, y);
    right(rands(unit), colUnit, y);
    right(rands(qty * unit), colAmt, y);
    y -= 18;
  });
  if (items.length > maxRows) {
    const rest = items.slice(maxRows).reduce((s, i) => s + Number(i.quantity || 0) * Number(i.wholesale_unit_price || 0), 0);
    exVat += rest;
    text(`+ ${items.length - maxRows} further lines as per supplier order ${smdOrderNumber}`, m + 95, y, { size: 9, color: MUTE });
    right(rands(rest), colAmt, y);
    y -= 18;
  }
  y -= 4; hr(y); y -= 20;

  const vat = Math.round(exVat * (vatPct / 100) * 100) / 100;
  const itemsIncl = Math.round((exVat + vat) * 100) / 100;
  const total = Math.round(Number(smdTotal) * 100) / 100;
  const delivery = Math.round((total - itemsIncl) * 100) / 100;
  const sumRow = (label, value) => { right(label, W - m - 110, y); right(value, colAmt, y); y -= 16; };
  sumRow("Subtotal ex VAT", rands(exVat));
  sumRow(`VAT (${vatPct}%)`, rands(vat));
  if (Math.abs(delivery) >= 0.01) sumRow(delivery > 0 ? "Delivery and supplier charges (incl VAT)" : "Supplier adjustment", rands(delivery));
  y -= 4;
  page.drawRectangle({ x: W - m - 230, y: y - 16, width: 230, height: 26, color: ACC });
  text("AMOUNT PAYABLE", W - m - 220, y - 7, { size: 11, font: bold, color: WHITE });
  right(rands(total), W - m - 10, y - 7, { size: 11, font: bold, color: WHITE });
  y -= 52;

  // Payment details
  text("SUPPLIER PAYMENT DETAILS", m, y, { size: 9, font: bold, color: ACC });
  hr(y - 6);
  [["Account name", SMD_BENEFICIARY.name], ["Bank", SMD_BENEFICIARY.bank], ["Account number", SMD_BENEFICIARY.account],
   ["Branch code", SMD_BENEFICIARY.branch], ["Account type", SMD_BENEFICIARY.type], ["Payment reference", paymentReference]]
    .forEach(([k, v], i) => { const yy = y - 22 - i * 15; text(k, m, yy, { size: 9, color: MUTE }); text(v, m + 130, yy, { size: 9.5, font: bold }); });
  y -= 22 + 6 * 15 + 12;

  // Terms
  text("TERMS", m, y, { size: 9, font: bold, color: ACC });
  hr(y - 6);
  [
    "1. Payment by EFT in full on issue of this purchase order, using the supplier payment reference above.",
    `2. Proof of payment to be sent to ${SMD_BENEFICIARY.email}.`,
    `3. Pricing, line items and delivery are as confirmed on supplier order ${smdOrderNumber}.`,
    `4. Issued by ${BUYER.name} as buyer for customer order ${order.order_number}. It is not a supplier tax invoice.`,
  ].forEach((t, i) => text(t, m, y - 22 - i * 14, { size: 8.6 }));

  // Signature and footer (fixed position)
  const sy = 100;
  page.drawLine({ start: { x: m, y: sy }, end: { x: m + 200, y: sy }, thickness: 0.7, color: INK });
  page.drawLine({ start: { x: W / 2 + 10, y: sy }, end: { x: W / 2 + 160, y: sy }, thickness: 0.7, color: INK });
  text(`Authorised by: ${BUYER.signatory}`, m, sy - 13, { size: 8.5, color: MUTE });
  text(`Date: ${longDate(issuedAt)}`, W / 2 + 10, sy - 13, { size: 8.5, color: MUTE });
  centre(`${BUYER.name}  |  ${BUYER.reg}  |  ${BUYER.web}`, W / 2, 36, { size: 7.5, color: MUTE });

  const bytes = await pdf.save();
  return { bytes, number, filename: `PCA_Purchase_Order_${number}_SMD_${smdOrderNumber}.pdf`, exVat, vat, delivery, total };
}
