// Vercel serverless function: POST /api/analyze (Google Gemini, free tier)
const MODEL = process.env.MODEL || "gemini-3.1-flash-lite";
const MAX_B64 = 3_000_000;          // ~2.2 MB image
const LIMIT = 10, WINDOW_MS = 60_000; // 10 requests / minute / IP (best effort)
const hits = new Map();

const CATS = ["Plastic","Paper & Cardboard","Glass","Metal","Organic / Food","Electronics (E-waste)","Batteries","Hazardous / Chemical","Medical","Textile","Construction debris","Used oil / Automotive","Mixed / General waste","Not waste"];

function limited(ip) {
  const now = Date.now();
  const arr = (hits.get(ip) || []).filter(t => now - t < WINDOW_MS);
  arr.push(now); hits.set(ip, arr);
  if (hits.size > 5000) hits.clear();
  return arr.length > LIMIT;
}

function buildPrompt({ text, area, hasImage }) {
  return `You are the waste and environment analyst for "Green Lebanon", a project helping people in Lebanon sort and dispose of waste responsibly.
${hasImage ? "Analyze the item in the attached photo." : "Analyze this item description:\n" + text}
User area: ${area || "Lebanon (unspecified area)"}.

Respond with ONLY a JSON object (no markdown, no preface) in exactly this shape:
{"item":string,
"category":one of ${JSON.stringify(CATS)},
"threat":"none"|"low"|"moderate"|"high"|"critical" (environmental/health threat if mishandled: batteries, chemicals, medical waste, used oil, electronics = high; plastics in nature = moderate; clean paper = none),
"threatReason":string (1-2 sentences, specific),
"recyclable":boolean,
"recyclableNote":string (1 sentence),
"disposalWhere":string (correct disposal destination in Lebanon: municipal bin type, licensed hazardous-waste collector, hospital/pharmacy take-back, sorted-waste drop-off, etc.),
"disposalHow":string[] (2-4 short prep steps),
"recycleWhere":string[] (0-4 entries; empty if not recyclable. Facility types and, only if confident they really operate in Lebanon, organizations such as Arcenciel, Cedar Environmental, Recycle Lebanon, Beeatoona or municipal sorting centers. Prefer the user's area. NEVER invent addresses, phone numbers or businesses),
"doNot":string (one thing to avoid, e.g. burning, dumping in rivers or the sea),
"confidence":number 0-1}
If it is not waste or an item, use category "Not waste", threat "none", and explain in threatReason.`;
}

module.exports = async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });
  if (!process.env.GEMINI_API_KEY) return res.status(500).json({ error: "Server not configured" });

  const ip = (req.headers["x-forwarded-for"] || "").split(",")[0].trim() || "unknown";
  if (limited(ip)) return res.status(429).json({ error: "Too many requests. Wait a minute and try again." });

  const { image, mediaType, text, area } = req.body || {};
  const hasImage = typeof image === "string" && image.length > 0;
  if (!hasImage && !(typeof text === "string" && text.trim())) return res.status(400).json({ error: "Upload an image or text." });
  if (hasImage && image.length > MAX_B64) return res.status(413).json({ error: "Image too large." });
  if (hasImage && !["image/jpeg", "image/png", "image/webp", "image/gif"].includes(mediaType)) return res.status(400).json({ error: "Unsupported image type." });

  const prompt = buildPrompt({ text: String(text || "").slice(0, 4000), area: String(area || "").slice(0, 80), hasImage });
  const parts = hasImage
    ? [{ inline_data: { mime_type: mediaType, data: image } }, { text: prompt }]
    : [{ text: prompt }];

  const models = [...new Set([MODEL, "gemini-2.5-flash-lite", "gemini-flash-lite-latest", "gemini-2.5-flash", "gemini-flash-latest"])];
  let lastErr = "unknown", busy = false, quota = false;
  const t0 = Date.now();
  let timedOut = false;
  for (const m of models) {
    const left = 9000 - (Date.now() - t0);
    if (left < 1500) break;
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), Math.min(left, 8500));
    try {
      const call = (think) => fetch(`https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent`, {
        method: "POST",
        signal: ctl.signal,
        headers: { "content-type": "application/json", "x-goog-api-key": process.env.GEMINI_API_KEY },
        body: JSON.stringify({
          contents: [{ parts }],
          generationConfig: Object.assign({ responseMimeType: "application/json", maxOutputTokens: 2048 }, think ? { thinkingConfig: { thinkingLevel: "minimal" } } : {}),
        }),
      });
      const isG3 = m.startsWith("gemini-3");
      let r = await call(isG3);
      if (r.status === 400 && isG3) r = await call(false);
      const data = await r.json().catch(() => ({}));
      if (r.status === 429) { quota = true; lastErr = "429 quota"; continue; }
      if (r.status === 503) busy = true;
      if (!r.ok) { lastErr = `${r.status} ${data.error?.message || ""}`.slice(0, 200); continue; }
      let t = (data.candidates?.[0]?.content?.parts || []).map(p => p.text || "").join("").trim()
        .replace(/^```json/i, "").replace(/^```/, "").replace(/```$/, "").trim();
      const st = t.indexOf("{"), e = t.lastIndexOf("}");
      if (st !== -1 && e !== -1) t = t.slice(st, e + 1);
      return res.status(200).json(JSON.parse(t));
    } catch (err) {
      if (err.name === "AbortError") timedOut = true;
      lastErr = String(err.message || err).slice(0, 200);
    } finally {
      clearTimeout(timer);
    }
  }
  if (quota && !busy) return res.status(429).json({ error: "The free daily limit is used up. It resets daily, so try again tomorrow." });
  if (timedOut) return res.status(504).json({ error: "That took too long. Tap Analyze item again." });
  if (busy) return res.status(503).json({ error: "Google's AI is busy right now. Wait a minute and tap Analyze again." });
  return res.status(502).json({ error: "AI service error: " + lastErr });
};
