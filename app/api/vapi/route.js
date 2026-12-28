import { NextResponse } from 'next/server';
import { MongoClient } from 'mongodb';

let cachedClient = null;
let cachedDb = null;

async function getDb() {
  if (cachedDb) return cachedDb;

  const uri = process.env.MONGODB_URI;
  const dbName = process.env.MONGODB_DB_NAME || 'souq_pi';

  if (!uri) throw new Error('Missing MONGODB_URI');

  if (!cachedClient) {
    cachedClient = new MongoClient(uri);
    await cachedClient.connect();
  }

  cachedDb = cachedClient.db(dbName);
  return cachedDb;
}

export async function POST(req) {
  const secret = process.env.VAPI_SECRET;
  const providedSecret = req.headers.get('x-vapi-secret');

  if (!secret || providedSecret !== secret) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  let body;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }

  const calls = body?.message?.toolCallList || [];

  let result;
  try {
    const db = await getDb();
    const collectionName = process.env.MONGODB_PRODUCTS_COLLECTION || 'products';

    const products = await db
      .collection(collectionName)
      .find({}, { projection: { name: 1, price: 1, stock: 1, _id: 0 } })
      .limit(100)
      .toArray();

    result = JSON.stringify(
      products.map((p) => ({
        name: p.name ?? p.Name ?? '',
        price: p.price ?? p.Price ?? 0,
        stock: p.stock ?? p.Stock ?? 0,
      }))
    );
  } catch (err) {
    console.error('Vapi MongoDB error:', err);
    result = 'تعذر جلب المنتجات';
  }

  return NextResponse.json(
    {
      results: calls.map((c) => ({
        toolCallId: c.id,
        result,
      })),
    },
    { status: 200 }
  );
}
