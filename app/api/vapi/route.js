export default async function handler(req, res) {
  const secret = process.env.VAPI_SECRET;
  if (!secret || req.headers['x-vapi-secret'] !== secret) return res.status(401).end();

  const calls = req.body?.message?.toolCallList || [];
  let result;

  try {
    const r = await fetch(
      `https://api.airtable.com/v0/${process.env.AIRTABLE_BASE_ID}/Products?pageSize=100`,
      { headers: { Authorization: `Bearer ${process.env.AIRTABLE_TOKEN}` } }
    );
    if (!r.ok) throw new Error(`Airtable ${r.status}`);
    const { records } = await r.json();

    result = JSON.stringify(records.map(({ fields: f }) => ({
      name: f.Name, price: f.Price, stock: f.Stock
    })));
  } catch (e) {
    console.error(e);
    result = 'تعذر جلب المنتجات';
  }

  res.status(200).json({
    results: calls.map(c => ({ toolCallId: c.id, result }))
  });
}
