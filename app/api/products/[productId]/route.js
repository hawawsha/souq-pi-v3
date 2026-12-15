// app/api/products/[productId]/route.js
export const dynamic = "force-dynamic";

import { NextResponse } from "next/server";
import dbConnect from "@/lib/dbConnect";
import Product from "@/models/Product";

const MAX_PRODUCT_ID_LENGTH = 128;

function cleanProductId(value) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_PRODUCT_ID_LENGTH) return "";
  const lowered = trimmed.toLowerCase();
  if (lowered === "null" || lowered === "undefined") return "";
  return trimmed;
}

export async function GET(request, { params }) {
  try {
    const resolvedParams = await params;
    const productId = cleanProductId(resolvedParams?.productId);

    if (!productId) {
      console.log("HTTP Status: 400 - Missing or invalid productId");
      return NextResponse.json(
        { success: false, message: "معرف المنتج غير صالح" },
        { status: 400 }
      );
    }

    console.log("Fetching product by productId:", productId);

    await dbConnect();

    const product = await Product.findOne({ productId, status: "active" });

    if (!product) {
      console.log("HTTP Status: 404 - Product not found or inactive:", productId);
      return NextResponse.json(
        { success: false, message: "المنتج غير موجود" },
        { status: 404 }
      );
    }

    console.log("HTTP Status: 200 - Product found:", product.name);
    return NextResponse.json({ success: true, data: product }, { status: 200 });
  } catch (error) {
    console.log("HTTP Status: 500 - Error fetching product:", error.message);
    return NextResponse.json(
      { success: false, message: "حدث خطأ أثناء جلب المنتج" },
      { status: 500 }
    );
  }
}
