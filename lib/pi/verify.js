// التحقق من هوية مستخدم Pi على السيرفر بواسطة accessToken
export async function getPiUser(request) {
  const header = request.headers.get("authorization") || "";
  if (!header.startsWith("Bearer ")) return null;
  try {
    const res = await fetch("https://api.minepi.com/v2/me", {
      headers: { Authorization: header },
      cache: "no-store",
    });
    if (!res.ok) return null;
    const user = await res.json();
    return user?.uid ? user : null;
  } catch {
    return null;
  }
}
