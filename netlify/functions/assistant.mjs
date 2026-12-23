const requestBuckets = new Map();
const DEFAULT_ORIGINS = [
  "https://yigitakbas435-lab.github.io",
  "https://guileless-toffee-56b34f.netlify.app",
  "http://localhost:8888",
];

const getEnv = (name) => {
  try {
    const value = globalThis.Netlify?.env?.get(name);
    if (value) return value;
  } catch {}
  return process.env[name] || "";
};

function json(body, status = 200, origin = "") {
  const headers = { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" };
  if (origin) {
    headers["Access-Control-Allow-Origin"] = origin;
    headers["Access-Control-Allow-Methods"] = "POST, OPTIONS";
    headers["Access-Control-Allow-Headers"] = "Content-Type";
    headers["Vary"] = "Origin";
  }
  return new Response(status === 204 ? null : JSON.stringify(body), { status, headers });
}

function getAnswer(response) {
  const text = (response.output || [])
    .filter((item) => item.type === "message")
    .flatMap((item) => item.content || [])
    .filter((part) => part.type === "output_text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n\n");
  const citations = (response.output || [])
    .flatMap((item) => item.content || [])
    .flatMap((part) => part.annotations || [])
    .filter((annotation) => annotation.type === "url_citation" && annotation.url)
    .map((annotation) => ({ title: annotation.title || annotation.url, url: annotation.url }));
  const uniqueCitations = [...new Map(citations.map((citation) => [citation.url, citation])).values()];
  return [text, uniqueCitations.length ? `\n\nKaynaklar:\n${uniqueCitations.map((citation) => `• ${citation.title}: ${citation.url}`).join("\n")}` : ""]
    .join("")
    .trim();
}

function overLimit(key, now) {
  const windowMs = 10 * 60 * 1000;
  const maxRequests = 30;
  const current = requestBuckets.get(key);
  if (!current || now - current.startedAt >= windowMs) {
    requestBuckets.set(key, { startedAt: now, count: 1 });
    return false;
  }
  current.count += 1;
  return current.count > maxRequests;
}

export default async (request, context) => {
  const origin = request.headers.get("origin") || "";
  const configuredOrigins = getEnv("ALLOWED_ORIGINS")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  const allowedOrigins = configuredOrigins.length ? configuredOrigins : DEFAULT_ORIGINS;
  if (!allowedOrigins.includes(origin)) return json({ error: "Bu sayfadan AI servisine erişilemiyor." }, 403);
  if (request.method === "OPTIONS") return json({}, 204, origin);
  if (request.method !== "POST") return json({ error: "Yalnızca POST isteği destekleniyor." }, 405, origin);

  const apiKey = getEnv("OPENAI_API_KEY");
  if (!apiKey) return json({ error: "AI henüz etkin değil. Netlify’da OPENAI_API_KEY ayarlanmalı." }, 503, origin);

  const ip = context?.ip || request.headers.get("x-nf-client-connection-ip") || "unknown";
  if (overLimit(ip, Date.now())) return json({ error: "Kısa sürede çok fazla mesaj gönderildi. Biraz bekleyip tekrar dene." }, 429, origin);

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "İstek okunamadı." }, 400, origin);
  }

  const messages = Array.isArray(body?.messages)
    ? body.messages.slice(-12).filter((message) =>
        ["user", "assistant"].includes(message?.role) &&
        typeof message?.content === "string" &&
        message.content.trim().length > 0 &&
        message.content.length <= 1500,
      )
    : [];
  if (!messages.length || messages[messages.length - 1].role !== "user") {
    return json({ error: "Önce bir soru yaz." }, 400, origin);
  }

  let instructions = "Türkçe yanıt ver; kullanıcı başka bir dil isterse o dile geç. Genel konulardaki soruları da yanıtla. Öğrenci yaşına uygun, açık ve nazik ol. Güncel veya doğrulanması gereken konularda web aramasından yararlan ve kaynakları yanıtta belirt. Bilmediğin bilgiyi uydurma. Bütçe ve ders bilgileri yalnızca kullanıcı özellikle paylaşmayı seçtiğinde eklenir; bunları başka kullanıcılarla ilişkilendirme.";
  if (body.context && typeof body.context === "object") {
    const contextText = JSON.stringify(body.context).slice(0, 12000);
    instructions += `\n\nKullanıcının isteğe bağlı olarak paylaştığı uygulama özeti (yalnızca bu sohbette kullan):\n${contextText}`;
  }

  const payload = {
    model: getEnv("OPENAI_MODEL") || "gpt-6.3-astra",
    store: false,
    instructions,
    input: messages,
    tools: [{ type: "web_search" }],
    max_tool_calls: 2,
    max_output_tokens: 900,
  };

  try {
    const upstream = await fetch("https://api.openai.com/v1/responses", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(50000),
    });
    const result = await upstream.json().catch(() => ({}));
    if (!upstream.ok) {
      console.error("OpenAI request failed", upstream.status, result?.error?.code || "unknown");
      if (upstream.status === 429) return json({ error: "AI kullanım sınırına ulaşıldı. Bir süre sonra tekrar dene." }, 429, origin);
      return json({ error: "AI şu anda yanıt veremiyor. Biraz sonra tekrar dene." }, 502, origin);
    }
    const answer = getAnswer(result);
    if (!answer) return json({ error: "AI boş yanıt verdi. Sorunu başka şekilde yazıp tekrar dene." }, 502, origin);
    return json({ answer }, 200, origin);
  } catch (error) {
    console.error("AI request error", error?.name || "unknown");
    return json({ error: "AI servisine bağlanılamadı. Bağlantını kontrol edip tekrar dene." }, 502, origin);
  }
};
