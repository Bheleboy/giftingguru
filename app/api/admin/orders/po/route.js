import { NextResponse } from "next/server";
import { requireAdmin } from "../../../smd/admin-auth";
import { createServerClient } from "../../../../lib/pricing";
import { purchaseOrderFor } from "../../../../lib/fulfilment";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Downloads the PCA purchase order PDF for an order (admin only).
export async function GET(request) {
  const user = await requireAdmin(request);
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const orderId = new URL(request.url).searchParams.get("orderId") || "";
  try {
    const po = await purchaseOrderFor(createServerClient(), orderId);
    return new NextResponse(Buffer.from(po.bytes), {
      headers: { "content-type": "application/pdf", "content-disposition": `attachment; filename="${po.filename}"`, "cache-control": "no-store" },
    });
  } catch (error) {
    return NextResponse.json({ error: error.message }, { status: 400 });
  }
}
