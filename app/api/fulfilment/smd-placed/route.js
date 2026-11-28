import { NextResponse } from "next/server";
import { timingSafeEqual } from "node:crypto";
import { createServerClient } from "../../../lib/pricing";
import { handleSmdAutoResult } from "../../../lib/fulfilment";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function tokenOk(given) {
  const expected = process.env.SMD_ORDER_TOKEN || "";
  if (!expected || !given || given.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}

// Called by the smd-order Supabase function when an automated SMD checkout finishes.
export async function POST(request) {
  if (!tokenOk(request.headers.get("x-order-token") || "")) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const body = await request.json().catch(() => ({}));
  const orderId = String(body.orderId || "");
  if (!/^[0-9a-f-]{36}$/i.test(orderId)) return NextResponse.json({ error: "orderId required" }, { status: 400 });
  try {
    const result = await handleSmdAutoResult(createServerClient(), {
      orderId, placed: Boolean(body.placed), submitted: Boolean(body.submitted), error: body.error ? String(body.error).slice(0, 500) : "",
    });
    return NextResponse.json({ ok: true, ...result });
  } catch (error) {
    console.error("smd-placed callback failed", orderId, error?.message);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
