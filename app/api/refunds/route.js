// app/api/refunds/route.js
export const dynamic = "force-dynamic";

import { NextResponse } from "next/server";
import crypto from "crypto";
import dbConnect from "@/lib/dbConnect";
import { getPiUser } from "@/lib/pi/verify";
import Order from "@/models/Order";
import Refund from "@/models/Refund";
import Notification from "@/models/Notification";
import Log from "@/models/Log";

const REFUND_WINDOW_DAYS = 7;
const ELIGIBLE_ORDER_STATUSES = ["completed"];
const MAX_REASON_LENGTH = 500;
const MAX_ID_LENGTH = 128;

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

async function writeLog(action, level, refundId, orderId, actorUid, details) {
  try {
    await Log.create({ action, level, refundId, orderId, actorUid, details });
  } catch (err) {
    console.log("Warning: failed to write log:", err.message);
  }
}

export async function POST(request) {
  try {
    const body = await request.json().catch(() => null);
    const orderId = cleanId(body?.orderId);
    const bodyBuyerUid = cleanId(body?.buyerUid);
    const headerBuyerUid = cleanId((await getPiUser(request))?.uid);
    const adminSecret = request.headers.get("x-admin-secret");
    const isAdmin = isValidAdminSecret(adminSecret, process.env.ADMIN_SECRET);
    const cleanReason =
      typeof body?.reason === "string" ? body.reason.trim().slice(0, MAX_REASON_LENGTH) : "";

    if (!orderId || !bodyBuyerUid) {
      console.log("HTTP Status: 400 - Missing or invalid orderId or buyerUid");
      return NextResponse.json(
        { success: false, message: "orderId و buyerUid مطلوبان" },
        { status: 400 }
      );
    }

    if (!isAdmin && (!headerBuyerUid || headerBuyerUid !== bodyBuyerUid)) {
      console.log("HTTP Status: 403 - Buyer UID mismatch or missing header on refund POST:", headerBuyerUid, bodyBuyerUid);
      await writeLog("Refund Request Denied - Header UID Mismatch", "warning", null, orderId, headerBuyerUid || bodyBuyerUid, {});
      return NextResponse.json(
        { success: false, message: "هوية المشتري غير متطابقة أو مفقودة" },
        { status: 403 }
      );
    }

    const buyerUid = headerBuyerUid || bodyBuyerUid;

    await dbConnect();

    const order = await Order.findOne({ orderId });

    if (!order) {
      console.log("HTTP Status: 404 - Order not found:", orderId);
      return NextResponse.json(
        { success: false, message: "لم يتم العثور على الطلب" },
        { status: 404 }
      );
    }

    if (order.buyer.uid !== buyerUid) {
      console.log("HTTP Status: 403 - Buyer mismatch for order:", orderId);
      await writeLog("Refund Request Denied - Ownership Mismatch", "warning", null, orderId, buyerUid, {});
      return NextResponse.json(
        { success: false, message: "هذا الطلب لا يخصك" },
        { status: 403 }
      );
    }

    if (!ELIGIBLE_ORDER_STATUSES.includes(order.status) || order.payment?.status !== "completed") {
      console.log("HTTP Status: 400 - Order not eligible for refund:", orderId, order.status);
      return NextResponse.json(
        { success: false, message: "لا يمكن طلب استرجاع لهذا الطلب في حالته الحالية" },
        { status: 400 }
      );
    }

    const orderAgeDays = (Date.now() - new Date(order.createdAt).getTime()) / (1000 * 60 * 60 * 24);
    if (orderAgeDays > REFUND_WINDOW_DAYS) {
      console.log("HTTP Status: 400 - Refund window expired for order:", orderId);
      return NextResponse.json(
        { success: false, message: `انتهت مهلة الاسترجاع (${REFUND_WINDOW_DAYS} أيام من الشراء)` },
        { status: 400 }
      );
    }

    const cutoffDate = new Date(Date.now() - REFUND_WINDOW_DAYS * 24 * 60 * 60 * 1000);
    const lockedOrder = await Order.findOneAndUpdate(
      {
        orderId,
        "buyer.uid": buyerUid,
        status: { $in: ELIGIBLE_ORDER_STATUSES },
        "payment.status": "completed",
        createdAt: { $gte: cutoffDate },
      },
      {
        $set: { status: "refund_requested" },
      },
      { new: true }
    );

    if (!lockedOrder) {
      console.log("HTTP Status: 409 - Order state changed or not eligible during lock:", orderId);
      return NextResponse.json(
        { success: false, message: "لا يمكن إرسال طلب الاسترجاع لحالة الطلب الحالية" },
        { status: 409 }
      );
    }

    const existing = await Refund.findOne({
      orderId,
      status: { $in: ["pending", "approved", "processing", "completed"] },
    });

    if (existing) {
      await Order.findOneAndUpdate(
        { orderId, status: "refund_requested" },
        { $set: { status: "completed" } }
      );
      console.log("HTTP Status: 409 - Refund already requested for order:", orderId);
      return NextResponse.json(
        { success: false, message: "تم إرسال طلب استرجاع لهذا الطلب مسبقاً" },
        { status: 409 }
      );
    }

    let refund;
    try {
      refund = await Refund.create({
        orderId: lockedOrder.orderId,
        paymentId: lockedOrder.payment?.paymentId || null,
        buyerUid: lockedOrder.buyer.uid,
        buyerUsername: lockedOrder.buyer.username,
        sellerUid: lockedOrder.seller.uid,
        sellerUsername: lockedOrder.seller.username,
        productName: lockedOrder.product.name,
        amount: lockedOrder.payment.amount,
        reason: cleanReason,
        status: "pending",
      });
    } catch (createErr) {
      try {
        await Order.findOneAndUpdate(
          { orderId, status: "refund_requested" },
          { $set: { status: "completed" } }
        );
      } catch (revertErr) {
        console.log("Warning: failed to revert order status after refund create error:", revertErr.message);
      }
      throw createErr;
    }

    try {
      await Notification.create({
        uid: lockedOrder.buyer.uid,
        type: "refund",
        title: "Refund requested",
        message: `تم إرسال طلب استرجاع لطلب ${lockedOrder.product.name}`,
        data: { orderId, amount: lockedOrder.payment.amount, status: "pending" },
      });
      await Notification.create({
        uid: lockedOrder.seller.uid,
        type: "refund",
        title: "New refund request",
        message: `طلب استرجاع جديد لمنتج ${lockedOrder.product.name}`,
        data: { orderId, amount: lockedOrder.payment.amount, status: "pending" },
      });
    } catch (notifError) {
      console.log("Warning: failed to create refund notifications:", notifError.message);
    }

    await writeLog("Refund Requested", "info", refund.refundId, orderId, buyerUid, { amount: refund.amount });

    console.log("HTTP Status: 201 - Refund request created:", refund.refundId);
    return NextResponse.json(
      { success: true, message: "تم إرسال طلب الاسترجاع بنجاح", data: refund },
      { status: 201 }
    );
  } catch (error) {
    console.log("HTTP Status: 500 - Error creating refund:", error.message);
    return NextResponse.json(
      { success: false, message: "حدث خطأ أثناء إرسال طلب الاسترجاع" },
      { status: 500 }
    );
  }
}

export async function GET(request) {
  try {
    const { searchParams } = new URL(request.url);
    const buyerUid = cleanId(searchParams.get("buyerUid"));
    const adminSecret = request.headers.get("x-admin-secret");
    const isAdmin = isValidAdminSecret(adminSecret, process.env.ADMIN_SECRET);

    await dbConnect();

    if (buyerUid) {
      const requesterUid = cleanId((await getPiUser(request))?.uid);
      if (!isAdmin && (!requesterUid || requesterUid !== buyerUid)) {
        return NextResponse.json(
          { success: false, message: "غير مصرح لك بالاطلاع على طلبات الاسترجاع هذه" },
          { status: 403 }
        );
      }
      const refunds = await Refund.find({ buyerUid }).sort({ createdAt: -1 });
      return NextResponse.json({ success: true, data: refunds }, { status: 200 });
    }

    if (!isAdmin) {
      console.log("HTTP Status: 401 - Invalid or missing admin secret for refunds list");
      return NextResponse.json(
        { success: false, message: "غير مصرح لك" },
        { status: 401 }
      );
    }

    const refunds = await Refund.find({}).sort({ createdAt: -1 });
    console.log("HTTP Status: 200 - Fetched all refunds:", refunds.length);
    return NextResponse.json({ success: true, data: refunds }, { status: 200 });
  } catch (error) {
    console.log("HTTP Status: 500 - Error fetching refunds:", error.message);
    return NextResponse.json(
      { success: false, message: "حدث خطأ أثناء جلب طلبات الاسترجاع" },
      { status: 500 }
    );
  }
}
