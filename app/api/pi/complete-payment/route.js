// app/api/pi/complete-payment/route.js
export const dynamic = "force-dynamic";

import { NextResponse } from "next/server";
import dbConnect from "@/lib/dbConnect";
import Order from "@/models/Order";
import piClient from "@/lib/pi/config";

const MAX_ID_LENGTH = 128;

function isNonEmptyString(value) {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.trim().length <= MAX_ID_LENGTH
  );
}

export async function POST(request) {
  try {
    const body = await request.json().catch(() => null);
    const paymentId = isNonEmptyString(body?.paymentId) ? body.paymentId.trim() : "";
    const txid = isNonEmptyString(body?.txid) ? body.txid.trim() : "";

    if (!paymentId || !txid) {
      console.log("HTTP Status: 400 - Missing or invalid paymentId or txid");
      return NextResponse.json(
        { success: false, message: "paymentId و txid مطلوبان" },
        { status: 400 }
      );
    }

    await dbConnect();

    const order = await Order.findOne({ "payment.paymentId": paymentId });

    if (
      order &&
      order.payment?.status === "completed" &&
      order.payment?.txid &&
      order.payment.txid !== txid
    ) {
      console.log("HTTP Status: 409 - Conflicting txid for already completed order:", paymentId, txid);
      return NextResponse.json(
        { success: false, message: "هذا الطلب مكتمل مسبقاً بمعرف معاملة مختلف" },
        { status: 409 }
      );
    }

    // التأكد من عدم استخدام نفس txid لطلب آخر مسجل
    const duplicateTxOrder = await Order.findOne({
      "payment.txid": txid,
      ...(order ? { _id: { $ne: order._id } } : {}),
    });

    if (duplicateTxOrder) {
      console.log("HTTP Status: 409 - Duplicate txid detected:", txid);
      return NextResponse.json(
        { success: false, message: "معرف المعاملة (txid) مستخدم مسبقاً" },
        { status: 409 }
      );
    }

    // نكمل الدفع مع Pi Network أولاً (مع الحفاظ على إمكانية تسوية الدفعات العالقة غير المرتبطة بطلب محلي)
    const completedPayment = await piClient.completePayment(paymentId, txid);

    if (order) {
      order.payment.status = "completed";
      order.payment.txid = txid;
      order.status = "completed";
      await order.save();
      console.log("HTTP Status: 200 - Payment completed and order updated:", paymentId);
    } else {
      console.log("HTTP Status: 200 - Payment completed with Pi, but no matching local order:", paymentId);
    }

    return NextResponse.json(
      { success: true, message: "تم إتمام الدفع بنجاح", data: completedPayment },
      { status: 200 }
    );
  } catch (error) {
    console.log("HTTP Status: 500 - Error completing payment:", error.message);
    return NextResponse.json(
      { success: false, message: "حدث خطأ أثناء إتمام الدفع" },
      { status: 500 }
    );
  }
}
