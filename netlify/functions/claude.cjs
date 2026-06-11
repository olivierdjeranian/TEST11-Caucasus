const DEFAULT_MODEL = "claude-sonnet-4-6";
const DEFAULT_VERSION = "2023-06-01";

function json(statusCode, body) {
  return {
    statusCode,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  };
}

function extractText(blocks) {
  if (!Array.isArray(blocks)) return "";
  return blocks.map((block) => block?.text || "").join("\n").trim();
}

exports.handler = async function(event) {
  if (event.httpMethod !== "POST") {
    return json(405, { error: "Method not allowed" });
  }

  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    return json(500, { error: "ANTHROPIC_API_KEY manquante dans les variables d'environnement." });
  }

  try {
    const body = JSON.parse(event.body || "{}");
    const { content, system, maxTokens } = body;

    if (!content || !(typeof content === "string" || Array.isArray(content))) {
      return json(400, { error: "Le champ content est requis." });
    }

    const payload = {
      model: process.env.ANTHROPIC_MODEL || DEFAULT_MODEL,
      max_tokens: Math.min(Number(maxTokens) || 4000, 8000),
      system: system || "Tu es un assistant de recherche rigoureux.",
      messages: [{ role: "user", content }]
    };

    const response = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": process.env.ANTHROPIC_VERSION || DEFAULT_VERSION
      },
      body: JSON.stringify(payload)
    });

    const raw = await response.text();
    let data;
    try { data = JSON.parse(raw); } catch { data = { raw }; }

    if (!response.ok) {
      return json(response.status, { error: data?.error?.message || data?.raw || `Erreur Anthropic ${response.status}` });
    }

    return json(200, { text: extractText(data.content), usage: data.usage || null, model: data.model || payload.model });
  } catch (error) {
    return json(500, { error: error?.message || "Erreur serveur inconnue" });
  }
};
