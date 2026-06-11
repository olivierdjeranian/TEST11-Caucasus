export const config = {
  api: {
    bodyParser: {
      sizeLimit: "16mb"
    }
  }
};

const DEFAULT_MODEL   = "claude-sonnet-4-6";
const DEFAULT_VERSION = "2023-06-01";

function extractText(blocks) {
  if (!Array.isArray(blocks)) return "";
  return blocks.map(b => b?.text || "").join("\n").trim();
}

function hasPdf(content) {
  if (!Array.isArray(content)) return false;
  return content.some(b => b?.type === "document" && b?.source?.media_type === "application/pdf");
}

function errorType(status, data) {
  if (status === 429) return "rate_limit_error";
  if (status === 529) return "overloaded_error";
  if (status === 413) return "request_too_large";
  return data?.error?.type || "api_error";
}

export default async function handler(req, res) {
  // Toujours répondre en JSON — garantit que le frontend reçoit un objet parseable
  res.setHeader("Content-Type", "application/json");

  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Method not allowed", status: 405 });
  }

  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    return res.status(500).json({
      error:  "ANTHROPIC_API_KEY manquante. Configure cette variable dans Vercel → Settings → Environment Variables.",
      status: 500, type: "config_error"
    });
  }

  let body;
  try {
    body = typeof req.body === "string" ? JSON.parse(req.body) : req.body;
  } catch {
    return res.status(400).json({ error: "Corps de requête JSON invalide.", status: 400, type: "parse_error" });
  }

  const { content, system, maxTokens } = body || {};
  if (!content || !(typeof content === "string" || Array.isArray(content))) {
    return res.status(400).json({ error: "Le champ content est requis.", status: 400, type: "invalid_request" });
  }

  try {
    const headers = {
      "content-type":      "application/json",
      "x-api-key":         apiKey,
      "anthropic-version": process.env.ANTHROPIC_VERSION || DEFAULT_VERSION
    };
    if (hasPdf(content)) {
      headers["anthropic-beta"] = "pdfs-2024-09-25";
    }

    const payload = {
      model:      process.env.ANTHROPIC_MODEL || DEFAULT_MODEL,
      max_tokens: Math.min(Number(maxTokens) || 5000, 8000),
      system:     system || "Tu es un assistant de recherche rigoureux.",
      messages:   [{ role: "user", content }]
    };

    const response = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST", headers, body: JSON.stringify(payload)
    });

    const raw = await response.text();
    let data;
    try { data = JSON.parse(raw); } catch { data = { raw }; }

    if (!response.ok) {
      const httpStatus = response.status;
      const message    = data?.error?.message || data?.raw || `Erreur Anthropic ${httpStatus}`;
      const type       = errorType(httpStatus, data);
      const isRL       = httpStatus === 429 || httpStatus === 529;
      // Tente de lire un Retry-After de l'en-tête
      const retryAfter = response.headers?.get ? response.headers.get("retry-after") : null;

      // Transmet le code HTTP exact au frontend (important pour la gestion des retries)
      return res.status(httpStatus).json({
        error:      message,
        status:     httpStatus,
        type,
        retry:      isRL,
        retryAfter: retryAfter ? parseInt(retryAfter, 10) : null
      });
    }

    return res.status(200).json({
      text:  extractText(data.content),
      usage: data.usage || null,
      model: data.model || payload.model
    });

  } catch (err) {
    // Erreur réseau ou autre — toujours retourner JSON
    console.error("[api/claude.js]", err?.message || err);
    return res.status(500).json({
      error:  err?.message || "Erreur serveur inconnue",
      status: 500,
      type:   "server_error"
    });
  }
}
