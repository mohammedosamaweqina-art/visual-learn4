// Vercel serverless function: POST /api/analyze
// Keep GEMINI_API_KEY in Vercel Environment Variables. Never expose it in frontend code.

const PROMPT = `You are Visual Learn, an educational design engine. Analyze the lesson and reply ONLY with valid JSON (no markdown), in the SAME language as the lesson, using this exact structure: {"title":"short title","summary":"3-5 sentences","stats":[{"value":"key number or fact","label":"short label"}],"points":[{"emoji":"emoji","heading":"short heading","text":"explanation"}],"mind":{"center":"central topic","branches":[{"label":"branch","children":["short child"]}]},"flow":[{"step":"step name","detail":"explanation"}],"cards":[{"q":"question","a":"answer"}]}. Create 0-4 stats, 4-8 points, 3-6 mind-map branches with 2-3 short children each, 3-7 flow steps, and 6-10 flashcards. Be accurate to the source; do not invent facts. Keep labels concise.`;

const MODELS = [
  (process.env.GEMINI_MODEL || "gemini-3.8-flash").trim(),
  "gemini-3.5-flash-lite"
].filter((model, index, all) => model && all.indexOf(model) === index);

function parseRequestBody(body) {
  if (typeof body === "string") {
    try { return JSON.parse(body); } catch { return {}; }
  }
  return body && typeof body === "object" ? body : {};
}

function extractJson(raw) {
  const cleaned = String(raw || "")
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();
  try { return JSON.parse(cleaned); } catch (_) {
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start < 0 || end <= start) throw new Error("The AI response did not contain valid JSON.");
    return JSON.parse(cleaned.slice(start, end + 1));
  }
}

module.exports = async (req, res) => {
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return res.status(500).json({
      error: "Missing GEMINI_API_KEY. Add the Gemini API key in Vercel → Settings → Environment Variables, then redeploy."
    });
  }

  const body = parseRequestBody(req.body);
  const lessonText = typeof body.text === "string" ? body.text.trim() : "";
  const file = body.file || null;

  if (!lessonText && !file) {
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
  parts.push({ text: PROMPT + "\n\nLESSON:\n" + (lessonText || "(Analyze the attached file.)") });

  let lastStatus = 503;
  let lastMessage = "Gemini did not return a response.";

  // Keep the total runtime bounded: one short request per model, no long nested retries.
  for (let index = 0; index < MODELS.length; index++) {
    const model = MODELS[index];
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 22000);

    try {
      const response = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-goog-api-key": apiKey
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
        }
      );

      const result = await response.json().catch(() => ({}));
      if (response.ok) {
        const raw = (result.candidates?.[0]?.content?.parts || [])
          .map((part) => part.text || "")
          .join("");
        if (!raw) {
          return res.status(502).json({ error: "Gemini returned an empty response. Please try again." });
        }
        try {
          const data = extractJson(raw);
          return res.status(200).json({ data, model });
        } catch (error) {
          return res.status(502).json({ error: error.message || "Gemini returned an unreadable response." });
        }
      }

      lastStatus = response.status;
      lastMessage = result?.error?.message || `Gemini API returned HTTP ${response.status}.`;

      // Quota/auth/request errors should be shown directly; changing models won't fix them.
      if ([400, 401, 403, 404, 429].includes(response.status)) {
        const userMessage = response.status === 429
          ? "Gemini rate limit or free-tier quota reached. Wait for the quota to reset, or check usage and limits in Google AI Studio."
          : `Gemini API error (${response.status}): ${lastMessage}`;
        return res.status(response.status === 429 ? 429 : 502).json({ error: userMessage, provider_status: response.status });
      }

      // Only try the fallback for temporary provider/server errors.
      if (![500, 502, 503, 504].includes(response.status) || index === MODELS.length - 1) break;
    } catch (error) {
      if (error?.name === "AbortError") {
        lastStatus = 504;
        lastMessage = `The request to ${model} exceeded the 22-second timeout.`;
      } else {
        lastStatus = 502;
        lastMessage = error?.message || "Network error while contacting Gemini.";
      }
      if (index === MODELS.length - 1) break;
    } finally {
      clearTimeout(timeout);
    }
  }

  const status = lastStatus === 504 ? 504 : 503;
  return res.status(status).json({
    error: `Gemini could not complete the request. ${lastMessage}`,
    provider_status: lastStatus
  });
};
