// Vercel serverless function: POST /api/analyze
// Gemini API key must remain in Vercel Environment Variables (GEMINI_API_KEY).

const PROMPT = `You are Visual Learn, an educational design engine. Analyze the lesson and reply ONLY with valid JSON (no markdown), in the SAME language as the lesson, using this exact structure: {"title":"short title","summary":"3-5 sentences","stats":[{"value":"key number or fact","label":"short label"}],"points":[{"emoji":"emoji","heading":"short heading","text":"explanation"}],"mind":{"center":"central topic","branches":[{"label":"branch","children":["short child"]}]},"flow":[{"step":"step name","detail":"explanation"}],"cards":[{"q":"question","a":"answer"}]}. Create 0-4 stats, 4-8 points, 3-6 mind-map branches with 2-3 short children each, 3-7 flow steps, and 6-10 flashcards. Be accurate to the source; do not invent facts. Keep labels concise.`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function getModelCandidates() {
  const configured = (process.env.GEMINI_MODEL || "gemini-3.5-flash-lite").trim();
  // Try the configured model first, then known current Gemini models as fallbacks.
  // Fallbacks are attempted only for temporary capacity/rate-limit/server errors.
  return [...new Set([configured, "gemini-3.8-flash", "gemini-3.5-flash-lite"].filter(Boolean))];
}

module.exports = async (req, res) => {
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });

  const key = process.env.GEMINI_API_KEY || "";
  if (!key) {
    return res.status(503).json({ error: "Gemini API key is missing. Add GEMINI_API_KEY in Vercel → Settings → Environment Variables." });
  }

  let body = req.body;
  if (typeof body === "string") {
    try { body = JSON.parse(body); } catch { body = {}; }
  }
  const { text = "", file = null } = body || {};
  if (!String(text).trim() && !file) {
    return res.status(400).json({ error: "Upload a lesson or paste text first." });
  }

  const parts = [];
  if (file) {
    if (!file.data || !file.media_type) {
      return res.status(400).json({ error: "The uploaded file is incomplete. Please upload it again." });
    }
    if (!(file.media_type === "application/pdf" || file.media_type.startsWith("image/"))) {
      return res.status(400).json({ error: "Only images and PDF files can be analyzed as attachments." });
    }
    if (file.data.length > 4 * 1024 * 1024) {
      return res.status(413).json({ error: "This file is too large. Please upload a smaller image or PDF (under about 3 MB)." });
    }
    parts.push({ inlineData: { mimeType: file.media_type, data: file.data } });
  }
  parts.push({ text: PROMPT + "\n\nLESSON:\n" + (String(text).trim() || "(Analyze the attached file.)") });

  const models = getModelCandidates();
  let lastStatus = 503;
  let lastMessage = "Gemini models are temporarily unavailable.";

  for (const model of models) {
    // One short retry for temporary capacity spikes, then move to the fallback model.
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 55000);
        let response;
        try {
          const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
          response = await fetch(url, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-goog-api-key": key
            },
            body: JSON.stringify({
              contents: [{ role: "user", parts }],
              generationConfig: {
                responseMimeType: "application/json",
                temperature: 0.25,
                maxOutputTokens: 4000
              }
            }),
            signal: controller.signal
          });
        } finally {
          clearTimeout(timeout);
        }

        const result = await response.json().catch(() => ({}));
        if (response.ok) {
          const raw = (result.candidates?.[0]?.content?.parts || []).map((p) => p.text || "").join("");
          if (!raw) {
            lastStatus = 502;
            lastMessage = "Gemini returned an empty response. Please try again.";
            break;
          }
          let data;
          try {
            data = JSON.parse(raw);
          } catch {
            const clean = raw.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
            const start = clean.indexOf("{");
            const end = clean.lastIndexOf("}");
            if (start < 0 || end < start) throw new Error("The AI response was not valid JSON.");
            data = JSON.parse(clean.slice(start, end + 1));
          }
          return res.status(200).json({ data, model });
        }

        lastStatus = response.status;
        lastMessage = result?.error?.message || `Gemini API returned ${response.status}`;

        const temporary = [429, 500, 502, 503, 504].includes(response.status);
        if (!temporary) {
          return res.status(response.status === 400 ? 400 : 502).json({ error: `Gemini error (${response.status}): ${lastMessage}` });
        }
        if (attempt === 0) await sleep(900);
        else break;
      } catch (error) {
        lastStatus = 503;
        lastMessage = error?.name === "AbortError" ? "The Gemini request timed out." : (error?.message || "Network error while contacting Gemini.");
        if (attempt === 0) await sleep(900);
        else break;
      }
    }
  }

  if (lastStatus === 429) {
    return res.status(429).json({ error: "Gemini rate limit or free-tier quota reached on the available models. Please wait for the quota to reset, then try again." });
  }
  return res.status(503).json({ error: "Gemini is temporarily overloaded or unavailable across the fallback models. Please try again shortly. Details: " + lastMessage });
};
