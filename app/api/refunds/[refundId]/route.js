// app/api/refunds/[refundId]/route.js
export const dynamic = "force-dynamic";

import { NextResponse } from "next/server";
import crypto from "crypto";
import dbConnect from "@/lib/dbConnect";
import Order from "@/models/Order";
import Refund from "@/models/Refund";
import Balance from "@/models/Balance";
import Notification from "@/models/Notification";
import Log from "@/models/Log";
import piClient from "@/lib/pi/config";
import { submitA2UPayment } from "@/lib/pi/wallet";

const MAX_RETRIES = 2;

function isValidNonEmptyString(value) {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  const lowered = trimmed.toLowerCase();
  return lowered !== "null" && lowered !== "undefined";
}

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

async function writeLog(action, level, refundId, orderId, actorUid, details) {
  try {
    await Log.create({ action, level, refundId, orderId, actorUid, details });
  } catch (err) {
    console.log("Warning: failed to write log:", err.message);
  }
}

async function notify(uid, title, message, data) {
  try {
    await Notification.create({ uid, type: "refund", title, message, data });
  } catch (err) {
    console.log("Warning: failed to create notification:", err.message);
  }
}

/**
 * ينفّذ عملية الاسترجاع الفعلية عبر Pi Blockchain (A2U) مع حماية ضد تكرار إنشاء دفعة جديدة
 * إذا كان هناك paymentId محفوظ مسبقاً لنفس طلب الاسترجاع.
 */
async function executeRefundPayment(refund) {
  let paymentId = isValidNonEmptyString(refund.transactionId) ? refund.transactionId.trim() : "";

  if (!paymentId) {
    const created = await piClient.createA2UPayment({
      amount: refund.amount,
      memo: `Refund for order ${refund.orderId}`,
      metadata: { orderId: refund.orderId, refundId: refund.refundId },
      uid: refund.buyerUid,
    });

    const createdId = created?.identifier;
    if (!isValidNonEmptyString(createdId)) {
      throw new Error("لم يتم الحصول على معرف دفعة صالح (paymentId) من Pi Network");
    }

    paymentId = createdId.trim();
    refund.transactionId = paymentId;
    await refund.save();
  }

  let txid = isValidNonEmptyString(refund.txid) ? refund.txid.trim() : "";

  if (!txid) {
    const paymentDetails = await piClient.getPayment(paymentId);
    const recipientAddress = paymentDetails?.to_address;

    if (!isValidNonEmptyString(recipientAddress)) {
      throw new Error("لم يتم الحصول على عنوان محفظة المستلم من Pi Network");
    }

    const submittedTxid = await submitA2UPayment({
      paymentIdentifier: paymentId,
      recipientAddress: recipientAddress.trim(),
      amount: refund.amount,
    });

    if (!isValidNonEmptyString(submittedTxid)) {
      throw new Error("لم يتم الحصول على معرف معاملة بلوك تشين صالح (txid)");
    }

    txid = submittedTxid.trim();
    refund.txid = txid;
    await refund.save();
  }

  await piClient.completePayment(paymentId, txid);

  return {
    paymentId,
    txid,
  };
}

export async function PATCH(request, { params }) {
  const { refundId: rawRefundId } = await params;
  const refundId = isValidNonEmptyString(rawRefundId) ? rawRefundId.trim() : "";

  try {
    const adminSecret = request.headers.get("x-admin-secret");
    if (!isValidAdminSecret(adminSecret, process.env.ADMIN_SECRET)) {
      console.log("HTTP Status: 401 - Invalid or missing admin secret");
      return NextResponse.json(
        { success: false, message: "غير مصرح لك" },
        { status: 401 }
      );
    }

    if (!refundId) {
      console.log("HTTP Status: 400 - Missing refundId param");
      return NextResponse.json(
        { success: false, message: "refundId مطلوب" },
        { status: 400 }
      );
    }

    const body = await request.json();
    const action = typeof body?.action === "string" ? body.action.trim() : "";
    const rejectionReason =
      typeof body?.rejectionReason === "string" ? body.rejectionReason.trim().slice(0, 500) : "";

    if (!["approve", "reject", "retry"].includes(action)) {
      console.log("HTTP Status: 400 - Invalid action:", action);
      return NextResponse.json(
        { success: false, message: "action غير صالح" },
        { status: 400 }
      );
    }

    await dbConnect();

    const currentRefund = await Refund.findOne({ refundId });
    if (!currentRefund) {
      console.log("HTTP Status: 404 - Refund not found:", refundId);
      return NextResponse.json(
        { success: false, message: "طلب الاسترجاع غير موجود" },
        { status: 404 }
      );
    }

    // ===== رفض الطلب =====
    if (action === "reject") {
      if (currentRefund.status === "completed") {
        return NextResponse.json(
          { success: false, message: "لا يمكن رفض طلب استرجاع مكتمل" },
          { status: 400 }
        );
      }

      if (currentRefund.status === "processing") {
        return NextResponse.json(
          { success: false, message: "الطلب قيد التنفيذ حالياً ولا يمكن رفضه" },
          { status: 409 }
        );
      }

      if (currentRefund.status === "rejected") {
        return NextResponse.json(
          { success: true, message: "الطلب مرفوض بالفعل", data: currentRefund },
          { status: 200 }
        );
      }

      const rejectedRefund = await Refund.findOneAndUpdate(
        { refundId, status: { $in: ["pending", "failed"] } },
        {
          $set: {
            status: "rejected",
            rejectionReason,
          },
        },
        { new: true }
      );

      if (!rejectedRefund) {
        return NextResponse.json(
          { success: false, message: "لا يمكن رفض طلب الاسترجاع في حالته الحالية" },
          { status: 409 }
        );
      }

      await Order.findOneAndUpdate(
        { orderId: rejectedRefund.orderId, status: "refund_requested" },
        { $set: { status: "completed" } }
      );

      await notify(
        rejectedRefund.buyerUid,
        "Refund rejected",
        `تم رفض طلب استرجاع ${rejectedRefund.productName}`,
        {
          orderId: rejectedRefund.orderId,
          status: "rejected",
        }
      );
      await writeLog("Refund Rejected", "info", refundId, rejectedRefund.orderId, "admin", {
        rejectionReason,
      });

      console.log("HTTP Status: 200 - Refund rejected:", refundId);
      return NextResponse.json(
        { success: true, message: "تم رفض الطلب", data: rejectedRefund },
        { status: 200 }
      );
    }

    // ===== موافقة أو إعادة محاولة: تنفيذ التحويل الفعلي =====
    if (currentRefund.status === "completed") {
      return NextResponse.json(
        { success: false, message: "تم استرجاع هذا الطلب مسبقاً" },
        { status: 400 }
      );
    }

    if (currentRefund.status === "rejected") {
      return NextResponse.json(
        { success: false, message: "الطلب مرفوض ولا يمكن تنفيذه" },
        { status: 400 }
      );
    }

    if (currentRefund.status === "processing") {
      return NextResponse.json(
        { success: false, message: "عملية الاسترجاع قيد التنفيذ حالياً" },
        { status: 409 }
      );
    }

    if (action === "retry" && currentRefund.status !== "failed") {
      return NextResponse.json(
        { success: false, message: "إعادة المحاولة متاحة فقط للطلبات الفاشلة" },
        { status: 400 }
      );
    }

    if ((currentRefund.retryCount || 0) > MAX_RETRIES) {
      return NextResponse.json(
        { success: false, message: "تم تجاوز الحد الأقصى لعدد محاولات إعادة التنفيذ" },
        { status: 400 }
      );
    }

    const allowedStartStatuses = action === "retry" ? ["failed"] : ["pending", "approved"];
    const refund = await Refund.findOneAndUpdate(
      {
        refundId,
        status: { $in: allowedStartStatuses },
        retryCount: { $lte: MAX_RETRIES },
      },
      {
        $set: {
          status: "processing",
          approvedBy: "admin",
          approvedAt: currentRefund.approvedAt || new Date(),
        },
      },
      { new: true }
    );

    if (!refund) {
      console.log("HTTP Status: 409 - Refund already locked or state changed:", refundId);
      return NextResponse.json(
        { success: false, message: "الطلب قيد المعالجة أو تغيرت حالته" },
        { status: 409 }
      );
    }

    await writeLog("Refund Approved", "info", refundId, refund.orderId, "admin", {});

    let lastError = null;
    let attempt = Number(refund.retryCount) || 0;

    while (attempt <= MAX_RETRIES) {
      try {
        const { paymentId, txid } = await executeRefundPayment(refund);

        if (
          !isValidNonEmptyString(paymentId) ||
          !isValidNonEmptyString(txid) ||
          !isValidNonEmptyString(refund.transactionId) ||
          !isValidNonEmptyString(refund.txid)
        ) {
          throw new Error("تعذّر التحقق من وجود paymentId و txid صالحين قبل إكمال الاسترجاع");
        }

        refund.status = "completed";
        refund.completedAt = new Date();
        await refund.save();

        await Order.findOneAndUpdate(
          { orderId: refund.orderId },
          { $set: { status: "refunded" } }
        );

        try {
          await Balance.findOneAndUpdate(
            { uid: refund.sellerUid },
            { $inc: { totalRefunds: refund.amount } },
            { upsert: true, new: true }
          );
        } catch (balErr) {
          console.log("Warning: failed to update balance:", balErr.message);
        }

        await notify(
          refund.buyerUid,
          "Refund completed",
          `تم استرجاع ${refund.amount} π بنجاح`,
          {
            orderId: refund.orderId,
            amount: refund.amount,
            status: "completed",
            txid,
          }
        );

        await writeLog("Refund Completed", "info", refundId, refund.orderId, "admin", {
          paymentId,
          txid,
        });

        console.log("HTTP Status: 200 - Refund completed:", refundId, txid);
        return NextResponse.json(
          { success: true, message: "تم تنفيذ الاسترجاع بنجاح", data: refund },
          { status: 200 }
        );
      } catch (error) {
        lastError = error;
        attempt += 1;
        refund.retryCount = attempt;
        await refund.save();
        await writeLog("Pi API Error", "error", refundId, refund.orderId, "admin", {
          attempt,
          error: error.message,
        });
        console.log(`HTTP Status: 500 - Refund execution attempt ${attempt} failed:`, error.message);
      }
    }

    refund.status = "failed";
    await refund.save();

    await notify(
      refund.buyerUid,
      "Refund failed",
      `تعذّر تنفيذ استرجاع ${refund.productName} حالياً`,
      {
        orderId: refund.orderId,
        status: "failed",
      }
    );
    await writeLog("Refund Failed", "error", refundId, refund.orderId, "admin", {
      error: lastError?.message,
    });

    console.log("HTTP Status: 500 - Refund failed after retries:", refundId, lastError?.message);
    return NextResponse.json(
      {
        success: false,
        message: "فشل تنفيذ الاسترجاع بعد عدة محاولات. يمكنك إعادة المحاولة لاحقاً.",
      },
      { status: 500 }
    );
  } catch (error) {
    console.log("HTTP Status: 500 - Error processing refund action:", error.message);
    return NextResponse.json(
      { success: false, message: "حدث خطأ أثناء معالجة طلب الاسترجاع" },
      { status: 500 }
    );
  }
}
