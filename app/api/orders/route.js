cat << 'EOF' > app/api/orders/route.js
// app/api/orders/route.js
export const dynamic = "force-dynamic";

import { NextResponse } from "next/server";
import crypto from "crypto";
import dbConnect from "@/lib/dbConnect";
import Order from "@/models/Order";
import Product from "@/models/Product";
import Notification from "@/models/Notification";

const MAX_ID_LENGTH = 128;
const MAX_USERNAME_LENGTH = 100;

const ALLOWED_TRANSITIONS = {
  pending: ["approved", "cancelled", "completed"],
  approved: ["completed", "cancelled"],
  completed: ["refund_requested"],
  cancelled: [],
  refund_requested: ["refunded", "completed"],
  refunded: [],
};

function isValidAdminSecret(providedSecret, expectedSecret) {
  if (typeof providedSecret !== "string" || typeof expectedSecret !== "string") {
    return false;
  }
  if (!providedSecret || !expectedSecret) {
    return false;
  }
  const a = Buffer.from(providedSecret, "utf8");
  const b = Buffer.from(expectedSecret, "utf8");
  if (a.length !== b.length) {
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

function cleanId(value) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_ID_LENGTH) return "";
  return trimmed;
}

export async function GET(request) {
  try {
    const { searchParams } = new URL(request.url);
    const buyerUid = cleanId(searchParams.get("buyerUid"));

    if (!buyerUid) {
      console.log("HTTP Status: 400 - Missing or invalid buyerUid query param");
      return NextResponse.json(
        { success: false, message: "buyerUid مطلوب" },
        { status: 400 }
      );
    }

    const adminSecret = request.headers.get("x-admin-secret");
    const requesterUid = cleanId(request.headers.get("x-buyer-uid"));
    const isAdmin = isValidAdminSecret(adminSecret, process.env.ADMIN_SECRET);

    if (!isAdmin && (!requesterUid || requesterUid !== buyerUid)) {
      console.log("HTTP Status: 403 - Unauthorized orders GET:", requesterUid, buyerUid);
      return NextResponse.json(
        { success: false, message: "غير مصرح لك بالاطلاع على هذه الطلبات" },
        { status: 403 }
      );
    }

    await dbConnect();

    const orders = await Order.find({ "buyer.uid": buyerUid }).sort({ createdAt: -1 });

    console.log("HTTP Status: 200 - Fetched orders for buyer:", buyerUid, "count:", orders.length);
    return NextResponse.json({ success: true, data: orders }, { status: 200 });
  } catch (error) {
    console.log("HTTP Status: 500 - Error fetching orders:", error.message);
    return NextResponse.json(
      { success: false, message: "حدث خطأ أثناء جلب الطلبات" },
      { status: 500 }
    );
  }
}

export async function PATCH(request) {
  try {
    const body = await request.json().catch(() => null);
    const orderId = cleanId(body?.orderId);
    const status = typeof body?.status === "string" ? body.status.trim() : "";

    if (!orderId || !status) {
      console.log("HTTP Status: 400 - Missing orderId or status");
      return NextResponse.json(
        { success: false, message: "orderId و status مطلوبان" },
        { status: 400 }
      );
    }

    const allowedStatuses = ["cancelled", "pending", "approved", "completed"];
    if (!allowedStatuses.includes(status)) {
      console.log("HTTP Status: 400 - Invalid status:", status);
      return NextResponse.json(
        { success: false, message: "قيمة status غير صالحة" },
        { status: 400 }
      );
    }

    const adminSecret = request.headers.get("x-admin-secret");
    const requesterUid = cleanId(request.headers.get("x-buyer-uid"));
    const isAdmin = isValidAdminSecret(adminSecret, process.env.ADMIN_SECRET);

    await dbConnect();

    const order = await Order.findOne({ orderId });

    if (!order) {
      console.log("HTTP Status: 404 - Order not found:", orderId);
      return NextResponse.json(
        { success: false, message: "لم يتم العثور على الطلب" },
        { status: 404 }
      );
    }

    const isOwner = Boolean(requesterUid && order.buyer?.uid === requesterUid);
    if (!isAdmin && !isOwner) {
      console.log("HTTP Status: 403 - Unauthorized order PATCH:", requesterUid, orderId);
      return NextResponse.json(
        { success: false, message: "غير مصرح لك بتعديل هذا الطلب" },
        { status: 403 }
      );
    }

    if (!isAdmin && status !== "cancelled") {
      console.log("HTTP Status: 403 - Non-admin attempted non-cancel status change:", status);
      return NextResponse.json(
        { success: false, message: "غير مصرح لك بتغيير حالة الطلب إلى هذه الحالة" },
        { status: 403 }
      );
    }

    if (order.status === status) {
      return NextResponse.json(
        { success: true, message: "حالة الطلب محدّثة بالفعل", data: order },
        { status: 200 }
      );
    }

    const nextStates = ALLOWED_TRANSITIONS[order.status] || [];
    if (!nextStates.includes(status)) {
      console.log("HTTP Status: 400 - Invalid transition:", order.status, "->", status);
      return NextResponse.json(
        { success: false, message: "لا يمكن تغيير حالة الطلب من حالته الحالية إلى الحالة المطلوبة" },
        { status: 400 }
      );
    }

    if (status === "cancelled" && order.payment?.status === "completed") {
      console.log("HTTP Status: 400 - Cannot cancel paid order directly:", orderId);
      return NextResponse.json(
        { success: false, message: "لا يمكن إلغاء طلب مكتمل الدفع مباشرة؛ يرجى استخدام طلب الاسترجاع" },
        { status: 400 }
      );
    }

    const previousStatus = order.status;
    order.status = status;

    if (status === "cancelled") {
      if (order.payment?.status !== "completed") {
        order.payment.status = "cancelled";
      }
      if (previousStatus === "pending" || previousStatus === "approved") {
        try {
          await Product.findOneAndUpdate(
            { productId: order.product?.productId },
            { $inc: { stock: 1 } }
          );
        } catch (stockErr) {
          console.log("Warning: failed to restore stock on cancel:", stockErr.message);
        }
      }
    }

    await order.save();

    console.log("HTTP Status: 200 - Order status updated:", orderId, previousStatus, "->", status);
    return NextResponse.json(
      { success: true, message: "تم تحديث حالة الطلب", data: order },
      { status: 200 }
    );
  } catch (error) {
    console.log("HTTP Status: 500 - Error updating order status:", error.message);
    return NextResponse.json(
      { success: false, message: "حدث خطأ أثناء تحديث حالة الطلب" },
      { status: 500 }
    );
  }
}

export async function POST(request) {
  try {
    const body = await request.json().catch(() => null);
    const productId = cleanId(body?.productId);
    const bodyBuyerUid = cleanId(body?.buyerUid);
    const headerBuyerUid = cleanId(request.headers.get("x-buyer-uid"));
    const adminSecret = request.headers.get("x-admin-secret");
    const isAdmin = isValidAdminSecret(adminSecret, process.env.ADMIN_SECRET);

    if (!productId || !bodyBuyerUid) {
      console.log("HTTP Status: 400 - Missing or invalid productId or buyerUid");
      return NextResponse.json(
        { success: false, message: "productId و buyerUid مطلوبان" },
        { status: 400 }
      );
    }

    if (!isAdmin && (!headerBuyerUid || headerBuyerUid !== bodyBuyerUid)) {
      console.log("HTTP Status: 403 - Buyer UID mismatch or missing header on order POST:", headerBuyerUid, bodyBuyerUid);
      return NextResponse.json(
        { success: false, message: "هوية المشتري غير متطابقة أو مفقودة" },
        { status: 403 }
      );
    }

    const buyerUid = headerBuyerUid || bodyBuyerUid;
    const buyerUsername =
      typeof body?.buyerUsername === "string" && body.buyerUsername.trim()
        ? body.buyerUsername.trim().slice(0, MAX_USERNAME_LENGTH)
        : buyerUid;

    await dbConnect();

    const product = await Product.findOne({ productId });

    if (!product) {
      console.log("HTTP Status: 404 - Product not found:", productId);
      return NextResponse.json(
        { success: false, message: "المنتج غير موجود" },
        { status: 404 }
      );
    }

    if (product.status !== "active") {
      console.log("HTTP Status: 400 - Product is not active:", productId, product.status);
      return NextResponse.json(
        { success: false, message: "المنتج غير متاح للشراء حالياً" },
        { status: 400 }
      );
    }

    const numericPrice = Number(product.price);
    if (!Number.isFinite(numericPrice) || numericPrice <= 0) {
      console.log("HTTP Status: 400 - Invalid product price:", productId, product.price);
      return NextResponse.json(
        { success: false, message: "سعر المنتج غير صالح" },
        { status: 400 }
      );
    }

    const reservedProduct = await Product.findOneAndUpdate(
      {
        productId,
        status: "active",
        stock: { $gte: 1 },
      },
      {
        $inc: { stock: -1 },
      },
      { new: true }
    );

    if (!reservedProduct) {
      console.log("HTTP Status: 409 - Out of stock:", productId);
      return NextResponse.json(
        { success: false, message: "الكمية المطلوبة غير متوفرة في المخزون" },
        { status: 409 }
      );
    }

    let order;
    try {
      order = await Order.create({
        buyer: {
          uid: buyerUid,
          username: buyerUsername,
        },
        seller: {
          uid: product.seller?.uid || "hawawsheh-store",
          username: product.seller?.username || "Hawawsheh Store",
        },
        product: {
          productId: product.productId,
          name: product.name,
          price: numericPrice,
        },
        payment: {
          amount: numericPrice,
          status: "pending",
        },
        status: "pending",
      });
    } catch (createErr) {
      try {
        await Product.findOneAndUpdate(
          { productId },
          { $inc: { stock: 1 } }
        );
      } catch (rollbackErr) {
        console.log("Warning: failed to rollback stock:", rollbackErr.message);
      }
      throw createErr;
    }

    console.log("HTTP Status: 201 - Order created:", order.orderId);

    try {
      await Notification.create({
        uid: order.buyer.uid,
        type: "payment",
        title: "Payment pending",
        message: `Payment of ${order.payment.amount} PI for order ${order.orderId}`,
        data: {
          orderId: order.orderId,
          amount: order.payment.amount,
          status: order.payment.status,
        },
      });
    } catch (notifError) {
      console.log("Warning: failed to create notification:", notifError.message);
    }

    return NextResponse.json(
      { success: true, message: "تم إنشاء الطلب بنجاح", data: order },
      { status: 201 }
    );
  } catch (error) {
    console.log("HTTP Status: 500 - Error creating order:", error.message);
    return NextResponse.json(
      { success: false, message: "حدث خطأ أثناء إنشاء الطلب" },
      { status: 500 }
    );
  }
}
EOF
