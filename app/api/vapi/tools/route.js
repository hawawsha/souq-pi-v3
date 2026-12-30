// أدوات المساعد الصوتي (Vapi) - قراءة فقط
export const dynamic = "force-dynamic";

import { NextResponse } from "next/server";
import dbConnect from "@/lib/dbConnect";
import Product from "@/models/Product";
import Order from "@/models/Order";

// سر مختلف لكل مساعد: سر الزبون لا يفتح أدوات المالك
function getRole(request) {
  const secret =
    request.headers.get("x-vapi-secret") ||
    (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!secret) return null;
  if (secret === process.env.VAPI_OWNER_SECRET) return "owner";
  if (secret === process.env.VAPI_CUSTOMER_SECRET) return "customer";
  return null;
}

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

async function searchProducts({ query }, role) {
  const text = String(query || "").trim().slice(0, 80);
  const filter = role === "owner" ? {} : { status: "active" };
  if (text) {
    const rx = new RegExp(escapeRegex(text), "i");
    filter.$or = [{ name: rx }, { category: rx }, { description: rx }];
  }
  const total = await Product.countDocuments(filter);
  const items = await Product.find(filter).sort({ createdAt: -1 }).limit(5).lean();
  return {
    total,
    products: items.map((p) => ({
      name: p.name,
      price: p.price,
      currency: p.priceCurrency,
      category: p.category,
      ...(role === "owner"
        ? { stock: p.stock, status: p.status }
        : { available: p.stock > 0 }),
    })),
  };
}

async function ordersSummary() {
  const rows = await Order.aggregate([
    { $group: { _id: "$status", count: { $sum: 1 }, amount: { $sum: "$payment.amount" } } },
  ]);
  return {
    currency: "PI",
    byStatus: rows.map((r) => ({ status: r._id, count: r.count, amount: r.amount })),
  };
}

async function orderStatus({ orderId }) {
  const id = String(orderId || "").trim().toLowerCase();
  // يكفي أول 6 خانات من رقم الطلب
  if (id.length < 6) return { error: "أعطني أول ست خانات من رقم الطلب على الأقل" };
  const found = await Order.find({ orderId: new RegExp("^" + escapeRegex(id)) }).limit(2).lean();
  if (found.length !== 1) return { error: found.length ? "الرقم غير كاف" : "الطلب غير موجود" };
  const o = found[0];
  return {
    product: o.product.name,
    amount: o.payment.amount,
    status: o.status,
  };
}

const TOOLS = {
  search_products: { run: searchProducts, roles: ["owner", "customer"] },
  orders_summary: { run: ordersSummary, roles: ["owner"] },
  order_status: { run: orderStatus, roles: ["owner"] },
};

export async function POST(request) {
  const role = getRole(request);
  if (!role) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const body = await request.json().catch(() => null);
  const calls = body?.message?.toolCallList;
  if (!Array.isArray(calls)) return NextResponse.json({ results: [] });

  const results = [];
  for (const call of calls.slice(0, 5)) {
    const name = call.function?.name || call.name;
    let result;
    try {
      let args = call.function?.arguments ?? call.arguments ?? call.parameters ?? {};
      if (typeof args === "string") args = JSON.parse(args || "{}");
      const tool = TOOLS[name];
      if (!tool || !tool.roles.includes(role)) {
        result = { error: "غير مسموح" };
      } else {
        await dbConnect();
        result = await tool.run(args, role);
      }
    } catch (error) {
      console.error("[vapi-tools]", name, error.message);
      result = { error: "المعلومة غير متوفرة حالياً" };
    }
    results.push({ toolCallId: call.id, result: JSON.stringify(result) });
  }
  return NextResponse.json({ results });
}
