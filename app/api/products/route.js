// app/api/products/route.js
export const dynamic = "force-dynamic";

import { NextResponse } from "next/server";
import dbConnect from "@/lib/dbConnect";
import Product from "@/models/Product";
import crypto from "crypto";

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

function sanitizeImages(images) {
  const list = Array.isArray(images) ? images : images ? [images] : [];
  return list
    .filter((item) => typeof item === "string")
    .map((item) => item.trim())
    .filter((url) => url.startsWith("https://") || url.startsWith("/"));
}

export async function GET() {
  try {
    await dbConnect();

    const products = await Product.find({ status: "active" }).sort({ createdAt: -1 });

    console.log("HTTP Status: 200 - Fetched products:", products.length);
    return NextResponse.json(
      { success: true, data: products },
      { status: 200 }
    );
  } catch (error) {
    console.log("HTTP Status: 500 - Error fetching products:", error.message);
    return NextResponse.json(
      { success: false, message: "حدث خطأ أثناء جلب المنتجات" },
      { status: 500 }
    );
  }
}

export async function POST(request) {
  try {
    const adminSecret = request.headers.get("x-admin-secret");
    if (!isValidAdminSecret(adminSecret, process.env.ADMIN_SECRET)) {
      console.log("HTTP Status: 401 - Invalid or missing admin secret");
      return NextResponse.json(
        { success: false, message: "غير مصرح لك بإضافة منتجات" },
        { status: 401 }
      );
    }

    const body = await request.json();
    const {
      name,
      description,
      price,
      priceCurrency,
      category,
      images,
      stock,
      sellerUid,
      sellerUsername,
      sellerWallet,
    } = body || {};

    const cleanName = typeof name === "string" ? name.trim() : "";
    const numericPrice = typeof price === "number" ? price : Number(price);

    if (!cleanName || !Number.isFinite(numericPrice) || numericPrice <= 0) {
      console.log("HTTP Status: 400 - Invalid name or price");
      return NextResponse.json(
        { success: false, message: "name و price صالح أكبر من صفر مطلوبان" },
        { status: 400 }
      );
    }

    const rawStock = stock === undefined || stock === null || stock === "" ? 0 : Number(stock);
    if (!Number.isInteger(rawStock) || rawStock < 0) {
      console.log("HTTP Status: 400 - Invalid stock value:", stock);
      return NextResponse.json(
        { success: false, message: "قيمة stock يجب أن تكون عدداً صحيحاً غير سالب" },
        { status: 400 }
      );
    }

    const normalizedCurrency =
      typeof priceCurrency === "string" && priceCurrency.trim().toUpperCase() === "PI"
        ? "PI"
        : "PI";

    const cleanImages = sanitizeImages(images);

    await dbConnect();

    const product = await Product.create({
      productId: crypto.randomUUID(),
      name: cleanName,
      description: typeof description === "string" ? description.trim() : "",
      price: numericPrice,
      priceCurrency: normalizedCurrency,
      category: typeof category === "string" ? category.trim() : "",
      images: cleanImages,
      stock: rawStock,
      seller: {
        uid: typeof sellerUid === "string" && sellerUid.trim() ? sellerUid.trim() : "hawawsheh-store",
        username:
          typeof sellerUsername === "string" && sellerUsername.trim()
            ? sellerUsername.trim()
            : "Hawawsheh Store",
        walletAddress: typeof sellerWallet === "string" ? sellerWallet.trim() : "",
      },
      status: "active",
    });

    console.log("HTTP Status: 201 - Product created:", product.productId);
    return NextResponse.json(
      { success: true, message: "تم إنشاء المنتج بنجاح", data: product },
      { status: 201 }
    );
  } catch (error) {
    console.log("HTTP Status: 500 - Error creating product:", error.message);
    return NextResponse.json(
      { success: false, message: "حدث خطأ أثناء إنشاء المنتج" },
      { status: 500 }
    );
  }
}
