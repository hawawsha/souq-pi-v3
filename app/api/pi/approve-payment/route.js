// app/api/pi/approve-payment/route.js
export const dynamic = "force-dynamic";

import { NextResponse } from "next/server";
import dbConnect from "@/lib/dbConnect";
import Order from "@/models/Order";
import piClient from "@/lib/pi/config";

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

export async function POST(request) {
  try {
    const body = await request.json();
    const paymentId = isNonEmptyString(body?.paymentId) ? body.paymentId.trim() : "";
    const orderId = isNonEmptyString(body?.orderId) ? body.orderId.trim() : "";

    if (!paymentId || !orderId) {
      console.log("HTTP Status: 400 - Missing paymentId or orderId");
      return NextResponse.json(
        { success: false, message: "paymentId و orderId مطلوبان" },
        { status: 400 }
      );
    }

    await dbConnect();

    const order = await Order.findOne({ orderId });

    if (!order) {
      console.log("HTTP Status: 404 - Order not found:", orderId);
      return NextResponse.json(
        { success: false, message: "لم يتم العثور على الطلب" },
        { status: 404 }
      );
    }

    if (order.status === "cancelled" || order.status === "refunded" || order.status === "refund_requested") {
      console.log("HTTP Status: 400 - Order not eligible for payment approval:", orderId, order.status);
      return NextResponse.json(
        { success: false, message: "حالة الطلب لا تسمح بالموافقة على الدفع" },
        { status: 400 }
      );
    }

    if (order.payment?.status === "completed" || order.status === "completed") {
      console.log("HTTP Status: 400 - Order already completed:", orderId);
      return NextResponse.json(
        { success: false, message: "تم إتمام الدفع لهذا الطلب مسبقاً" },
        { status: 400 }
      );
    }

    // إذا وُجدت دالة getPayment في piClient، نتحقق من تطابق المبلغ قبل الموافقة
    if (typeof piClient.getPayment === "function") {
      const paymentDetails = await piClient.getPayment(paymentId);
      const expectedAmount = Number(order.payment?.amount ?? order.product?.price);
      const remoteAmount = Number(paymentDetails?.amount);

      if (
        Number.isFinite(expectedAmount) &&
        expectedAmount > 0 &&
        Number.isFinite(remoteAmount) &&
        Math.abs(remoteAmount - expectedAmount) > 1e-6
      ) {
        console.log("HTTP Status: 400 - Payment amount mismatch:", orderId, remoteAmount, expectedAmount);
        return NextResponse.json(
          { success: false, message: "قيمة الدفعة لا تتطابق مع مبلغ الطلب" },
          { status: 400 }
        );
      }
    }

    const approvedPayment = await piClient.approvePayment(paymentId);

    order.payment.paymentId = paymentId;
    order.payment.status = "approved";
    if (order.status === "pending") {
      order.status = "approved";
    }

    await order.save();

    console.log("HTTP Status: 200 - Payment approved successfully:", paymentId);
    return NextResponse.json(
      { success: true, message: "تمت الموافقة على الدفع بنجاح", data: approvedPayment },
      { status: 200 }
    );
  } catch (error) {
    console.log("HTTP Status: 500 - Error approving payment:", error.message);
    return NextResponse.json(
      { success: false, message: "حدث خطأ أثناء الموافقة على الدفع" },
      { status: 500 }
    );
  }
}
