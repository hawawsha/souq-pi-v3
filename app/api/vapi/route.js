import { MongoClient } from 'mongodb';

let clientPromise;

function getClient() {
  if (!process.env.MONGODB_URI) {
    throw new Error('MONGODB_URI is missing');
  }
  if (!clientPromise) {
    clientPromise = new MongoClient(process.env.MONGODB_URI, {
      serverSelectionTimeoutMS: 5000,
    })
      .connect()
      .catch((e) => {
        clientPromise = null;
        throw e;
      });
  }
  return clientPromise;
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const secret = process.env.VAPI_SECRET;
  if (!secret || req.headers['x-vapi-secret'] !== secret) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const calls = req.body?.message?.toolCallList || [];

  try {
    const client = await getClient();
    const dbName = process.env.MONGODB_DB;
    const db = dbName ? client.db(dbName) : client.db();

    const products = await db
      .collection('products')
      .find({}, { projection: { _id: 0, name: 1, price: 1, stock: 1, category: 1 } })
      .limit(100)
      .toArray();

    const categories = [
      ...new Set(products.map((p) => p.category).filter(Boolean)),
    ];

    const results = calls.map((c) => {
      const toolName = (c.function?.name || c.name || '').toLowerCase();
      const payload =
        toolName.includes('categor') || toolName.includes('قسم')
          ? { ok: true, categories }
          : { ok: true, categories, products };

      return {
        toolCallId: c.id,
        result: JSON.stringify(payload),
      };
    });

    return res.status(200).json({ results });
  } catch (e) {
    console.error('Vapi tool error:', e);
    return res.status(200).json({
      results: calls.map((c) => ({
        toolCallId: c.id,
        result: JSON.stringify({ ok: false, error: 'تعذر جلب بيانات المتجر حالياً' }),
      })),
    });
  }
}
