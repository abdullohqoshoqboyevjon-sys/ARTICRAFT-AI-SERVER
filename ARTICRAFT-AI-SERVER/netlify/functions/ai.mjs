const MODEL = "gemini-2.5-flash";

export default async (request) => {
  if (request.method === "GET") {
    return Response.json({ ok: true, service: "ARTICRAFT AI" });
  }
  if (request.method !== "POST") {
    return Response.json({ error: "Method not allowed" }, { status: 405 });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return Response.json({ error: "Server AI key is not configured" }, { status: 503 });
  }

  try {
    const payload = await request.json();
    const message = typeof payload.message === "string" ? payload.message.trim() : "";
    const modules = Array.isArray(payload.modules)
      ? payload.modules.filter((name) => typeof name === "string").slice(0, 250)
      : [];

    if (!message || message.length > 4000) {
      return Response.json({ error: "Message is empty or too long" }, { status: 400 });
    }

    const systemInstruction = `Sen ARTICRAFTVISUALS Minecraft 1.21.4 modining ichidagi ARTICRAFT AI yordamchisisan. Faqat o'zbek tilida, qisqa va aniq javob ber. Foydalanuvchiga mod sozlamalarini tushuntir.
Mavjud modullar ro'yxati: ${modules.join(", ")}.
Agar foydalanuvchi modulni yoqish yoki o'chirishni aniq so'rasa, javob oxirida quyidagi formatda JSON qaytar: {"actions":[{"type":"toggle","module":"MODULNING_ANIQ_NOMI","enabled":true}]}. Faqat ro'yxatda bor modul nomidan foydalan. Boshqa holatda actions bo'sh bo'lsin. Hech qachon boshqa kod, buyruq yoki faylni ishga tushirishni taklif qilma. JSON obyektini javob oxirida alohida qaytar.`;

    const upstream = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent?key=${encodeURIComponent(apiKey)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemInstruction }] },
          contents: [{ role: "user", parts: [{ text: message }] }],
          generationConfig: { temperature: 0.35, maxOutputTokens: 700 },
        }),
      },
    );

    const data = await upstream.json();
    if (!upstream.ok) {
      console.error("Gemini upstream error", upstream.status, data?.error?.message);
      return Response.json({ error: "AI provider request failed" }, { status: 502 });
    }

    const text = data?.candidates?.[0]?.content?.parts
      ?.map((part) => part.text || "").join("\n").trim();
    if (!text) return Response.json({ error: "Empty AI response" }, { status: 502 });
    return Response.json({ text });
  } catch (error) {
    console.error("ARTICRAFT AI function error", error);
    return Response.json({ error: "Invalid request or server error" }, { status: 400 });
  }
};
