import React, {
  useCallback, useEffect, useMemo, useRef, useState
} from "react";

// ════════════════════════════════════════════════════════════
// STORAGE KEYS — NE PAS MODIFIER (contrainte absolue)
// ════════════════════════════════════════════════════════════
const KB_KEY       = "cp-kb-v4";
const META_KEY     = "cp-meta-v4";
const QUEUE_KEY    = "cp-queue-v4";
const ENDPOINT_KEY = "cp-endpoint-v4";

// ════════════════════════════════════════════════════════════
// CONFIGURATION
// ════════════════════════════════════════════════════════════
const MAX_CONCURRENT         = 1;
const MAX_FILE_MB            = 2.9;  // Limite réelle Vercel : ~4 MB total après encodage base64 (+33%)
const WARN_FILE_MB           = 2.0;  // Zone orange : risque d'approcher la limite
const MAX_RETRIES_RATE_LIMIT = 3;
const MAX_RETRIES_NETWORK    = 2;
const MAX_RETRIES_TIMEOUT    = 2;
const CD_A1_RATE_MS          = 300_000;
const CD_RATE_LIMIT_MS       = 180_000;
const CD_NETWORK_MS          = 180_000;
const CD_TIMEOUT_MS          = 120_000;
const INTER_FILE_SUCCESS_MS  = 8_000;
const LIST_DISPLAY           = 200; // Max entrées affichées dans la liste (données toutes en mémoire)

// ── IndexedDB — stockage illimité (remplace localStorage pour la base) ──
const IDB_NAME    = "caucasus-philosophicus";
const IDB_VERSION = 1;
const IDB_STORE   = "kb";

// ════════════════════════════════════════════════════════════
// CLASSIFICATION DES ERREURS — ANTI-BOUCLE INFINIE
// ════════════════════════════════════════════════════════════

function classifyError(err) {
  const rawMsg  = String(err?.message || err?.error || "");
  const msg     = rawMsg.toLowerCase();
  const http    = err?.status || 0;
  const errType = String(err?.errType || "").toLowerCase();
  const httpTag = http ? `[HTTP ${http}] ` : "";

  // ── 1. PRIORITÉ AU STATUS HTTP (règles strictes) ──────────

  if (http === 401) return {
    type: "authentication_error", sleepStatus: "stopped", canRetry: false, maxRetries: 0,
    userMessage: `${httpTag}Clé API invalide ou absente — vérifier ANTHROPIC_API_KEY dans les variables d'environnement Vercel.`, rawMsg
  };
  if (http === 402) return {
    type: "quota_exhausted", sleepStatus: "stopped", canRetry: false, maxRetries: 0,
    userMessage: `${httpTag}Paiement requis — recharger le compte sur console.anthropic.com, puis cliquer Réessayer.`, rawMsg
  };
  if (http === 403) return {
    type: "permission_error", sleepStatus: "stopped", canRetry: false, maxRetries: 0,
    userMessage: `${httpTag}Accès refusé — vérifier les droits de la clé API Anthropic.`, rawMsg
  };
  if (http === 413) return {
    type: "too_big", sleepStatus: "too_big", canRetry: false, maxRetries: 0,
    userMessage: `${httpTag}Vercel rejette ce fichier — encodage base64 dépasse ~4 MB. Maximum par fichier : 2.9 Mo. Découper en 20–25 pages sur ilovepdf.com/split-pdf.`, rawMsg
  };
  // HTTP 429 → TOUJOURS rate_limit, sans exception
  if (http === 429) {
    const retryAfterSec = err?.retryAfter ? parseInt(err.retryAfter, 10) : 0;
    return {
      type: "rate_limit", sleepStatus: "rate_limited", canRetry: true, maxRetries: MAX_RETRIES_RATE_LIMIT,
      retryAfterSec,
      userMessage: `${httpTag}Limite tokens/min Anthropic atteinte — réessai automatique après cooldown.`, rawMsg
    };
  }
  if (http === 529) return {
    type: "overloaded", sleepStatus: "rate_limited", canRetry: true, maxRetries: MAX_RETRIES_RATE_LIMIT,
    userMessage: `${httpTag}Serveur Anthropic surchargé — réessai différé.`, rawMsg
  };

  // ── 2. DÉTECTION PAR MESSAGE (status non déterminant) ─────

  // Réseau / "Failed to fetch" — AVANT rate_limit (pas de status HTTP)
  if (msg.includes("failed to fetch") || msg.includes("networkerror") ||
      msg.includes("net::err") || msg.includes("econnrefused") ||
      err?.name === "NetworkError") {
    return {
      type: "network", sleepStatus: "network_pause", canRetry: true, maxRetries: MAX_RETRIES_NETWORK,
      userMessage: `Erreur réseau — désactiver le VPN, vérifier la connexion, puis réessayer.`, rawMsg
    };
  }

  // Rate-limit par message (inclut "billing tier" dans un contexte de rate-limit)
  if (errType === "rate_limit_error" ||
      msg.includes("rate limit") || msg.includes("rate_limit") ||
      msg.includes("input tokens per minute") || msg.includes("tokens per minute") ||
      msg.includes("tokens per min") || msg.includes("requests per minute") ||
      msg.includes("would exceed your organization")) {
    return {
      type: "rate_limit", sleepStatus: "rate_limited", canRetry: true, maxRetries: MAX_RETRIES_RATE_LIMIT,
      userMessage: `${httpTag}Limite tokens/min Anthropic atteinte — réessai automatique.`, rawMsg
    };
  }

  // Overloaded par message
  if (errType === "overloaded_error" || msg.includes("overloaded")) {
    return {
      type: "overloaded", sleepStatus: "rate_limited", canRetry: true, maxRetries: MAX_RETRIES_RATE_LIMIT,
      userMessage: `${httpTag}Serveur Anthropic surchargé — réessai différé.`, rawMsg
    };
  }

  // Crédit insuffisant — UNIQUEMENT phrases explicites, jamais "billing" seul
  if (msg.includes("credit balance") || msg.includes("insufficient credits") ||
      msg.includes("billing hard limit") || msg.includes("payment required") ||
      errType === "billing_error") {
    return {
      type: "quota_exhausted", sleepStatus: "stopped", canRetry: false, maxRetries: 0,
      userMessage: `${httpTag}Crédit insuffisant — recharger sur console.anthropic.com, puis cliquer Réessayer.`, rawMsg
    };
  }

  // Authentification par message
  if (errType === "authentication_error" || msg.includes("invalid x-api-key") || msg.includes("api key")) {
    return {
      type: "authentication_error", sleepStatus: "stopped", canRetry: false, maxRetries: 0,
      userMessage: `${httpTag}Erreur d'authentification — vérifier ANTHROPIC_API_KEY dans Vercel.`, rawMsg
    };
  }

  // Timeout
  if (msg.includes("timeout") || msg.includes("120s") ||
      msg.includes("aborted") || err?.name === "AbortError") {
    return {
      type: "timeout", sleepStatus: "timeout_pause", canRetry: true, maxRetries: MAX_RETRIES_TIMEOUT,
      userMessage: `Timeout — document peut-être trop long pour l'API.`, rawMsg
    };
  }

  // Trop lourd — par message (fallback si status absent)
  if (msg.includes("request entity too large") || msg.includes("payload too large") ||
      msg.includes("too large") || msg.includes("request exceeds") || msg.includes("entity too large")) {
    return {
      type: "too_big", sleepStatus: "too_big", canRetry: false, maxRetries: 0,
      userMessage: `${httpTag}Vercel rejette ce fichier — encodage base64 dépasse ~4 MB. Maximum : 2.9 Mo. Découper en 20–25 pages sur ilovepdf.com/split-pdf.`, rawMsg
    };
  }

  // Générique — no retry auto
  return {
    type: "generic", sleepStatus: "stopped", canRetry: false, maxRetries: 0,
    userMessage: rawMsg || `Erreur inconnue${http ? ` (HTTP ${http})` : ""}`, rawMsg
  };
}

function getCooldownMs(errorType, agentId) {
  if (agentId === "A1") return CD_A1_RATE_MS;
  if (errorType === "rate_limit" || errorType === "overloaded") return CD_RATE_LIMIT_MS;
  if (errorType === "network")  return CD_NETWORK_MS;
  if (errorType === "timeout")  return CD_TIMEOUT_MS;
  return CD_RATE_LIMIT_MS;
}

// ════════════════════════════════════════════════════════════
// SECTION ÉPISTÉMIQUE
// ════════════════════════════════════════════════════════════
const EPISTEMIC_SUFFIX = `

════ ÉVALUATION CRITIQUE OBLIGATOIRE ════
CERTITUDE: [ÉTABLI / PROBABLE / HYPOTHÉTIQUE]
PERTINENCE_CNRS: [HAUTE / MOYENNE / FAIBLE]
NIVEAU_PREUVE: [TEXTE_PRIMAIRE / SOURCE_SECONDAIRE / INTERPRÉTATION / HYPOTHÈSE]
JUSTIFICATION: [une phrase expliquant le niveau de certitude retenu]
RÈGLE : distingue "le texte établit que…", "il est probable que…", "on peut supposer que…", "il reste incertain si…".`;

// ════════════════════════════════════════════════════════════
// AGENTS
// ════════════════════════════════════════════════════════════
const AGENTS = [
  {
    id: "A1", group: "sources", label: "A1", name: "Catalogues manuscrits", icon: "📜", color: "#d4ae52",
    keywords: ["čucak","cucak","catalog","mair","matenadaran","manuscrit","handschrift","inventory","cote","codex","ms ","mss"],
    prompt: `Tu analyses un catalogue de manuscrits arméniens pour le projet Caucasus Philosophicus.
Extrais TOUTES les notices à contenu philosophique.
Pour chaque manuscrit : COTE: | FONDS: | DATATION: | LIEU_COPIE: | CONTENU: | ETAT_EDITORIAL: | AXE_PROJET: | NOTES:
Sépare les fiches par ===. Note explicitement datations incertaines, attributions douteuses, lacunes.` + EPISTEMIC_SUFFIX
  },
  {
    id: "A2", group: "sources", label: "A2", name: "Articles académiques", icon: "📄", color: "#d4ae52",
    keywords: ["revue","journal","article","proceedings","annales","bulletin","zeitschrift","cahier","phronesis","mnemosyne","hermes","rhm"],
    prompt: `Analyse cet article académique pour le projet Caucasus Philosophicus.
1. RÉFÉRENCE COMPLÈTE  2. THÈSE CENTRALE (4-5 lignes)  3. ARGUMENTS CLÉS avec degré de solidité
4. PASSAGES SOURCES PRIMAIRES — citations exactes sur futurs contingents, modalité, destin, liberté
5. CONCEPTS TECHNIQUES  6. APPORT AU PROJET  7. LACUNES ET OBJECTIONS  8. BIBLIOGRAPHIE UTILE (5-10 réf.)` + EPISTEMIC_SUFFIX
  },
  {
    id: "A3", group: "sources", label: "A3", name: "Chapitres de livres", icon: "📖", color: "#d4ae52",
    keywords: ["chapitre","chapter","kapitel","dans ","in ","collected","essays","actes","festschrift","mélanges"],
    prompt: `Analyse ce chapitre d'ouvrage collectif pour le projet Caucasus Philosophicus.
1. RÉFÉRENCE COMPLÈTE  2. THÈSE DU CHAPITRE  3. CONTENU DÉTAILLÉ section par section
4. PASSAGES SOURCES PRIMAIRES  5. TRANSMISSION GREC → SYRIAQUE → ARMÉNIEN (attesté vs supposé)
6. CONCEPTS CLÉS  7. APPORT AU PROJET et limites` + EPISTEMIC_SUFFIX
  },
  {
    id: "A4", group: "sources", label: "A4", name: "Monographies", icon: "📚", color: "#d4ae52",
    keywords: ["monograph","monographie","these","thèse","dissertation","oxford","cambridge","brill","vrin","presses","university press","verlag"],
    prompt: `Analyse cette monographie pour le projet Caucasus Philosophicus.
1. RÉFÉRENCE COMPLÈTE  2. THÈSE GÉNÉRALE (5-6 lignes)  3. PLAN chapitre par chapitre
4. CHAPITRES PRIORITAIRES — résumé détaillé des 3-4 plus importants
5. CONTRIBUTION AU CHAMP  6. OUTILS (index, bibliographies)  7. PASSAGES À LIRE EN PRIORITÉ  8. LACUNES` + EPISTEMIC_SUFFIX
  },
  {
    id: "A5", group: "sources", label: "A5", name: "Textes primaires", icon: "🏺", color: "#d4ae52",
    keywords: ["aristote","aristotle","ammonius","alexandre","david","eznik","porphyre","porphyry","proclus","philon","philo","isagoge","interpretatione","categorias","analytica","invincible","anhaght"],
    prompt: `Analyse ce texte philosophique primaire pour le projet Caucasus Philosophicus.
1. IDENTIFICATION  2. STRUCTURE  3. DOCTRINES MODALES — TOUS les passages sur nécessité, contingence, futur, destin
4. ARGUMENTATION SUR LES FUTURS CONTINGENTS  5. TERMINOLOGIE TECHNIQUE  6. SOURCES DISCUTÉES
7. ORIGINALITÉ vs tradition  8. SI TEXTE ARMÉNIEN — transformations doctrinales, christianisation, néologismes` + EPISTEMIC_SUFFIX
  },
  {
    id: "B1", group: "analyse", label: "B1", name: "Chaîne doctrinale", icon: "⛓️", color: "#818cf8",
    keywords: ["determinism","fatalisme","destin","fate","contingent","modalit","necessit","possible","futur"],
    prompt: `Extrais la CHAÎNE DE TRANSMISSION des futurs contingents de ce document.
Pour chaque maillon : AUTEUR: | DOCTRINE: | RÉPOND_À: | TRANSFORMATIONS: | REPRIS_PAR: | LIEN_ARMÉNIEN: | CERTITUDE_LIEN:
Puis reconstitue le SCHÉMA DE TRANSMISSION complet. Indique documenté vs inféré.` + EPISTEMIC_SUFFIX
  },
  {
    id: "B2", group: "analyse", label: "B2", name: "Lexique modal", icon: "📝", color: "#818cf8",
    keywords: ["lexique","lexicon","terminolog","vocabulaire","glossaire","terme","traduction","translation"],
    prompt: `Extrais TOUT le vocabulaire modal et causal de ce document.
Pour chaque terme : TERME: | LANGUE: | TRANSCRIPTION: | TRADUCTION_FR: | ÉQUIVALENT_GREC: | DÉFINITION: | CONTEXTE: | TRANSFORMATION: | CERTITUDE:
Distingue équivalences établies et hypothèses étymologiques.` + EPISTEMIC_SUFFIX
  },
  {
    id: "B3", group: "analyse", label: "B3", name: "Éthique & gnomologie", icon: "⚖️", color: "#818cf8",
    keywords: ["sextus","zenon","zénon","philon","philo","eznik","gnomolog","sentence","maxime","ethique","éthique","moral","vertu","virtue"],
    prompt: `Analyse dimensions éthiques et gnomologiques de ce document.
1. THÈMES MORAUX (hérité/adapté/nouveau)  2. CATÉGORIES LOGIQUES SOUS-JACENTES
3. ARRIÈRE-PLAN STOÏCIEN (attesté vs probable)  4. ARRIÈRE-PLAN ARISTOTÉLICIEN
5. CHRISTIANISATION des concepts  6. PASSAGES CLÉS  7. LIEN AVEC LES FUTURS CONTINGENTS` + EPISTEMIC_SUFFIX
  },
  {
    id: "C1", group: "production", label: "C1", name: "Article scientifique", icon: "✍️", color: "#4ade80",
    keywords: [],
    prompt: `Produis des matériaux pour un article sur la réception arménienne des futurs contingents.
1. PARAGRAPHES RÉDIGÉS (2-3, style académique, avec notes suggérées)
2. MARQUEURS ÉPISTÉMIQUES  3. TRANSITION vers la chaîne grecque
4. FORMULATIONS À ÉVITER  5. CE QUI MANQUE pour solidifier l'argument` + EPISTEMIC_SUFFIX
  },
  {
    id: "C2", group: "production", label: "C2", name: "Dossier CNRS", icon: "🎯", color: "#4ade80",
    keywords: ["cnrs","cr1","cr2","section 32","section 35"],
    prompt: `Prépare éléments dossier CNRS d'Olivier D'Jeranian. Point critique : absence publication arménologie stricte.
1. FORMULATIONS ÉTAT DE L'ART avec auto-évaluation des lacunes
2. REFORMULATION STRATÉGIQUE  3. ARGUMENT DE LÉGITIMITÉ SCIENTIFIQUE
4. MOTS-CLÉS sections 32 et 35  5. RISQUES et comment les anticiper
6. PHRASE CLEF du projet (1 phrase, style ERC/ANR)` + EPISTEMIC_SUFFIX
  },
  {
    id: "C3", group: "production", label: "C3", name: "Dossier ERC", icon: "🌍", color: "#4ade80",
    keywords: ["erc","european research","horizon","starting grant","consolidator"],
    prompt: `Prépare éléments ERC SH4/SH5 pour Caucasus Philosophicus.
1. STATE OF THE ART (300 mots style ERC)  2. RESEARCH GAP  3. WORK PACKAGE avec jalons
4. INDICATEURS D'IMPACT  5. INTERDISCIPLINARITÉ  6. RISQUES ET MITIGATION` + EPISTEMIC_SUFFIX
  },
  {
    id: "D1", group: "veille", label: "D1", name: "Veille bibliographique", icon: "🔍", color: "#f97316",
    keywords: ["2024","2025","2026","recent","récent","new","nouveau"],
    prompt: `Évalue ce document pour Caucasus Philosophicus.
1. RÉFÉRENCE COMPLÈTE  2. NOUVEAUTÉ  3. PERTINENCE : HAUTE/MOYENNE/FAIBLE + justification
4. CONNEXION AUX AXES  5. SOLIDITÉ MÉTHODOLOGIQUE  6. OPPORTUNITÉ COLLABORATION
7. ACTION RECOMMANDÉE  8. CONNEXIONS (3-5 travaux)` + EPISTEMIC_SUFFIX
  }
];

const SYS = `Tu es l'assistant de recherche du projet "Caucasus Philosophicus" d'Olivier D'Jeranian, spécialiste de philosophie antique : stoïcisme, logique modale, futurs contingents, fatalisme, responsabilité. Le projet porte sur la réception de la philosophie grecque dans la tradition arménienne tardo-antique et médiévale. Sois précis, exhaustif, philologiquement prudent. RÈGLE ABSOLUE : distingue (a) faits établis par les textes, (b) inférences probables, (c) hypothèses spéculatives.`;

// ════════════════════════════════════════════════════════════
// UTILITAIRES
// ════════════════════════════════════════════════════════════
function detectAgent(filename) {
  const lower = filename.toLowerCase();
  for (const a of AGENTS) if (a.keywords.some(k => lower.includes(k))) return a;
  return AGENTS.find(a => a.id === "A2");
}
function extractSourceGroup(filename) {
  if (!filename) return "";
  const base = filename.replace(/\.(pdf|png|jpg|jpeg|webp)$/i, "").trim();
  const cleaned = base.replace(/[_\-\s]+(part|p|ch|chap|chapter|partie|tome|vol|volume|section|page|pg?|no?)[_\-\s]*\d+\s*$/i, "").replace(/[_\-\s]+\d+\s*$/i, "").trim();
  return (cleaned || base).trim();
}
function parseMetaFields(content) {
  if (!content) return { certitude: "HYPOTHÉTIQUE", pertinenceCNRS: "MOYENNE", niveauPreuve: "SOURCE_SECONDAIRE", justification: "" };
  const c = String(content);
  return {
    certitude:      c.match(/CERTITUDE\s*:\s*\[?(ÉTABLI|PROBABLE|HYPOTHÉTIQUE)\]?/i)?.[1]?.toUpperCase() || "HYPOTHÉTIQUE",
    pertinenceCNRS: c.match(/PERTINENCE[_\s]*CNRS\s*:\s*\[?(HAUTE|MOYENNE|FAIBLE)\]?/i)?.[1]?.toUpperCase() || "MOYENNE",
    niveauPreuve:   c.match(/NIVEAU[_\s]*PREUVE\s*:\s*\[?(TEXTE_PRIMAIRE|SOURCE_SECONDAIRE|INTERPRÉTATION|HYPOTHÈSE)\]?/i)?.[1]?.toUpperCase() || "SOURCE_SECONDAIRE",
    justification:  c.match(/JUSTIFICATION\s*:\s*\[?([^\n\]]{5,200})\]?/i)?.[1]?.trim() || ""
  };
}
function fmtMb(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "? Mo";
  return `${(bytes / 1024 / 1024).toFixed(1)} Mo`;
}
function newId() {
  const c = globalThis.crypto;
  return c?.randomUUID ? c.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}
function safeJsonParse(value, fallback) {
  if (value == null) return fallback;
  try { return JSON.parse(value); } catch { return fallback; }
}
function toBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => { const t = String(reader.result || ""); const c = t.indexOf(","); resolve(c >= 0 ? t.slice(c + 1) : t); };
    reader.onerror = () => reject(reader.error || new Error("Lecture impossible"));
    reader.readAsDataURL(file);
  });
}
function fileToContentBlock(file, base64) {
  const type = (file.type || "").toLowerCase();
  if (type === "application/pdf" || file.name.toLowerCase().endsWith(".pdf"))
    return { type: "document", source: { type: "base64", media_type: "application/pdf", data: base64 } };
  if (type.startsWith("image/"))
    return { type: "image", source: { type: "base64", media_type: type, data: base64 } };
  return { type: "document", source: { type: "base64", media_type: "application/pdf", data: base64 } };
}
async function downloadBlob(filename, content, mime = "text/plain;charset=utf-8") {
  const blob = new Blob([content], { type: mime });
  const url  = URL.createObjectURL(blob);
  const a    = document.createElement("a");
  a.href = url; a.download = filename; a.click();
  URL.revokeObjectURL(url);
}
function parseTxt(text) {
  const entries = [];
  for (const block of text.split(/\n\n\n+/)) {
    const lines = block.trim().split("\n");
    if (lines.length < 5 || !lines[0].startsWith("====")) continue;
    const hdr = lines[1] || ""; const fLine = lines[2] || ""; const dash = hdr.indexOf(" — ");
    if (dash === -1) continue;
    const agentLabel = hdr.slice(0, dash).trim();
    const fm = fLine.match(/Fichier\s*:\s*(.+?)\s*\|\s*Date\s*:\s*(.+)/);
    if (!fm) continue;
    const content = lines.slice(5).join("\n").trim();
    const agent = AGENTS.find(a => a.label === agentLabel) || AGENTS[1];
    const meta  = parseMetaFields(content);
    entries.push({ id: newId(), agentId: agent.id, agentLabel: agent.label, agentName: agent.name, agentColor: agent.color, agentGroup: agent.group, filename: fm[1].trim(), date: fm[2].trim(), timestamp: Date.now(), content: content.slice(0, 24000), size: "? Mo", words: content.split(/\s+/).filter(Boolean).length, sourceGroup: extractSourceGroup(fm[1].trim()), ...meta });
  }
  return entries;
}
function parseJson(data) {
  if (!Array.isArray(data)) throw new Error("Tableau JSON d'entrées attendu.");
  return data.filter(e => e && typeof e === "object" && e.filename && e.content).map(e => {
    const agent = AGENTS.find(a => a.id === e.agentId || a.label === e.agentLabel) || AGENTS[1];
    const meta  = parseMetaFields(e.content);
    return { id: e.id || newId(), agentId: e.agentId || agent.id, agentLabel: e.agentLabel || agent.label, agentName: e.agentName || agent.name, agentColor: e.agentColor || agent.color, agentGroup: e.agentGroup || agent.group, filename: e.filename, date: e.date || new Date().toLocaleDateString("fr-FR"), timestamp: e.timestamp || Date.now(), content: String(e.content).slice(0, 24000), size: e.size || "? Mo", words: e.words || String(e.content).split(/\s+/).filter(Boolean).length, sourceGroup: e.sourceGroup || extractSourceGroup(e.filename), certitude: e.certitude || meta.certitude, pertinenceCNRS: e.pertinenceCNRS || meta.pertinenceCNRS, niveauPreuve: e.niveauPreuve || meta.niveauPreuve, justification: e.justification || meta.justification || "" };
  });
}
// ════════════════════════════════════════════════════════════
// INDEXEDDB — couche de persistance illimitée
// ════════════════════════════════════════════════════════════

function idbOpen() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(IDB_NAME, IDB_VERSION);
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains(IDB_STORE)) {
        const store = db.createObjectStore(IDB_STORE, { keyPath: "id" });
        store.createIndex("timestamp", "timestamp", { unique: false });
        store.createIndex("agentId",   "agentId",   { unique: false });
      }
    };
    req.onsuccess = (e) => resolve(e.target.result);
    req.onerror   = (e) => reject(e.target.error);
  });
}

async function idbGetAll() {
  const db = await idbOpen();
  return new Promise((resolve, reject) => {
    const tx    = db.transaction(IDB_STORE, "readonly");
    const req   = tx.objectStore(IDB_STORE).index("timestamp").openCursor(null, "prev");
    const items = [];
    req.onsuccess = (e) => { const c = e.target.result; if (c) { items.push(c.value); c.continue(); } else resolve(items); };
    req.onerror   = (e) => reject(e.target.error);
  });
}

async function idbPut(entry) {
  const db = await idbOpen();
  return new Promise((resolve, reject) => {
    const tx  = db.transaction(IDB_STORE, "readwrite");
    const req = tx.objectStore(IDB_STORE).put(entry);
    req.onsuccess = () => resolve();
    req.onerror   = (e) => reject(e.target.error);
  });
}

async function idbDelete(id) {
  const db = await idbOpen();
  return new Promise((resolve, reject) => {
    const tx  = db.transaction(IDB_STORE, "readwrite");
    const req = tx.objectStore(IDB_STORE).delete(id);
    req.onsuccess = () => resolve();
    req.onerror   = (e) => reject(e.target.error);
  });
}

async function idbClear() {
  const db = await idbOpen();
  return new Promise((resolve, reject) => {
    const tx  = db.transaction(IDB_STORE, "readwrite");
    const req = tx.objectStore(IDB_STORE).clear();
    req.onsuccess = () => resolve();
    req.onerror   = (e) => reject(e.target.error);
  });
}

async function idbCount() {
  const db = await idbOpen();
  return new Promise((resolve, reject) => {
    const tx  = db.transaction(IDB_STORE, "readonly");
    const req = tx.objectStore(IDB_STORE).count();
    req.onsuccess = (e) => resolve(e.target.result);
    req.onerror   = (e) => reject(e.target.error);
  });
}

// Écrit un tableau entier dans IDB (clear + put pour chaque item)
async function idbReplaceAll(items) {
  await idbClear();
  const db = await idbOpen();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(IDB_STORE, "readwrite");
    const st = tx.objectStore(IDB_STORE);
    for (const e of items) st.put(e);
    tx.oncomplete = () => resolve();
    tx.onerror    = (e) => reject(e.target.error);
  });
}

// ── Migration localStorage → IndexedDB (one-shot) ─────────
async function migrateToIDB() {
  try {
    const count = await idbCount();
    if (count > 0) return; // Déjà migré
    // Essaye d'abord cp-kb-v4, puis cp-kb-v5
    const raw = localStorage.getItem(KB_KEY) || localStorage.getItem("cp-kb-v5");
    if (!raw) return;
    const entries = safeJsonParse(raw, []);
    if (!entries.length) return;
    await idbReplaceAll(entries);
    localStorage.removeItem(KB_KEY); // Libère de la place
    console.info(`[Caucasus] Migration localStorage → IndexedDB : ${entries.length} entrées.`);
  } catch (e) {
    console.warn("[Caucasus] Migration IDB échouée :", e);
  }
}

// Migration v5 localStorage → v4 localStorage (gardée pour compatibilité)
function migrateV5() {
  try {
    const v4 = localStorage.getItem(KB_KEY);
    if (v4 && safeJsonParse(v4, []).length > 0) return;
    const v5 = localStorage.getItem("cp-kb-v5");
    if (!v5) return;
    localStorage.setItem(KB_KEY, v5);
    const m5 = localStorage.getItem("cp-meta-v5");
    if (m5) localStorage.setItem(META_KEY, m5);
  } catch {}
}

// ════════════════════════════════════════════════════════════
// MOTEUR DE RECHERCHE — scoring par fréquence sur toute la base
// ════════════════════════════════════════════════════════════

function escapeRE(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function searchKB(query, allKb) {
  if (!query.trim() || !allKb.length) return [];
  const terms = query.toLowerCase()
    .split(/[\s,;]+/)
    .map(t => t.trim())
    .filter(t => t.length > 2);
  if (!terms.length) return [];

  return allKb
    .map(e => {
      const fname   = (e.filename   || "").toLowerCase();
      const content = (e.content    || "").toLowerCase();
      const agent   = (e.agentId    || "").toLowerCase();
      let score = 0;

      for (const t of terms) {
        const re = new RegExp(escapeRE(t), "g");
        // Nom de fichier — poids élevé
        score += (fname.match(re)   || []).length * 8;
        // Contenu — nombre d'occurrences (fréquence)
        const freq = (content.match(re) || []).length;
        score += freq;
        // Bonus : terme dans les 600 premiers caractères (champs COTE/FONDS/CONTENU)
        if (content.slice(0, 600).includes(t)) score += 4;
      }
      // Bonus A1 si la requête porte sur des manuscrits/catalogues
      const isMsQuery = terms.some(t =>
        ["catalogue","manuscrit","cote","fonds","hator","matenadaran","codex","ms","ms.","folio","colophon"].includes(t)
      );
      if (isMsQuery && agent === "a1") score += 6;

      return { e, score };
    })
    .filter(x => x.score > 0)
    .sort((a, b) => b.score - a.score);
}

// ════════════════════════════════════════════════════════════
// INVENTAIRE — extraction locale exhaustive (sans Claude)
// ════════════════════════════════════════════════════════════

const NOTICE_FIELDS = ["COTE","FONDS","DATATION","LIEU_COPIE","AUTEUR","TITRE",
                       "FOLIOS","CONTENU","ETAT_EDITORIAL","AXE_PROJET","NOTES"];

function parseNoticeBlock(block, filename) {
  const text = block.trim();
  if (!text || text.length < 5) return null;
  const n = { _source: filename, _raw: text.slice(0, 500) };
  for (const field of NOTICE_FIELDS) {
    const m = text.match(new RegExp(field + "\\s*:\\s*([^|\\n]+)", "i"));
    if (m) {
      const val = m[1].trim().replace(/\s+/g, " ");
      if (val && val !== "-" && val !== "?" && val !== "N/A" && val.length > 0) {
        n[field.toLowerCase()] = val;
      }
    }
  }
  const hasData = NOTICE_FIELDS.some(f => n[f.toLowerCase()]);
  return hasData ? n : null;
}

function extractNoticesFromEntry(entry) {
  if (!entry?.content) return [];
  return entry.content
    .split(/\n?\s*={3,}\s*\n?/)
    .map(b => parseNoticeBlock(b, entry.filename))
    .filter(Boolean);
}

function buildInventory(kb) {
  const a1 = kb.filter(e => e.agentId === "A1");
  const allNotices = [];
  for (const entry of a1) {
    const notices = extractNoticesFromEntry(entry);
    allNotices.push(...notices);
  }
  // Dédupliquer par COTE (conserver variantes si sources différentes)
  const seen = new Map();
  const deduped = [];
  for (const n of allNotices) {
    const cote = n.cote?.trim();
    if (!cote) { deduped.push({ ...n, _occurrences: 1 }); continue; }
    if (!seen.has(cote)) {
      seen.set(cote, deduped.length);
      deduped.push({ ...n, _occurrences: 1, _allSources: [n._source] });
    } else {
      const idx = seen.get(cote);
      deduped[idx]._occurrences = (deduped[idx]._occurrences || 1) + 1;
      if (!deduped[idx]._allSources.includes(n._source))
        deduped[idx]._allSources.push(n._source);
    }
  }
  const uniqueSources = [...new Set(a1.map(e => e.filename))];
  return {
    notices:      deduped,
    totalA1:      a1.length,
    totalNotices: allNotices.length,
    uniqueCotes:  [...seen.keys()].length,
    nbSources:    uniqueSources.length,
    sources:      uniqueSources.sort()
  };
}

const INVENTORY_TRIGGERS = [
  "liste toutes","lister toutes","lister tous","inventaire complet",
  "tous les manuscrits","toutes les cotes","toutes les notices",
  "toutes les entrées","exhaustif","recenser","inventorier",
  "ensemble des manuscrits","ensemble des cotes","tous les fonds"
];

function isInventoryQuery(q) {
  const l = q.toLowerCase();
  return INVENTORY_TRIGGERS.some(kw => l.includes(kw));
}

function invToCSV(notices) {
  const cols = ["cote","fonds","datation","lieu_copie","auteur","titre",
                "folios","contenu","etat_editorial","axe_projet","_source"];
  const hdrs = ["Cote","Fonds","Datation","Lieu de copie","Auteur","Titre",
                "Folios","Contenu phil.","État éditorial","Axe projet","Fichier source"];
  const rows = notices.map(n =>
    cols.map(c => '"' + String(n[c] || "").replace(/"/g, '""') + '"').join(",")
  );
  return [hdrs.join(","), ...rows].join("\n");
}
const S = {
  page:  { background: "#1e1a0e", minHeight: "100vh", fontFamily: "Palatino,'Palatino Linotype',Georgia,serif", color: "#f0e8c8", display: "flex", flexDirection: "column" },
  hdr:   { background: "linear-gradient(180deg,#2a2210,#1e1a0e)", borderBottom: "1px solid #483e20", padding: "0.9rem 2rem", display: "flex", justifyContent: "space-between", gap: "1rem", alignItems: "center", flexWrap: "wrap" },
  sc:    { fontSize: "0.58rem", letterSpacing: "0.28em", color: "#9c7c35", textTransform: "uppercase" },
  h1:    { margin: "0.15rem 0 0", fontSize: "1.18rem", color: "#d4ae52", fontWeight: "normal" },
  btn:   { background: "#2e2618", border: "1px solid #5c4c26", borderRadius: "7px", color: "#d4ae52", padding: "0.38rem 0.72rem", cursor: "pointer", fontSize: "0.7rem", fontFamily: "inherit" },
  inp:   { background: "#2e2618", border: "1px solid #463d1e", borderRadius: "7px", color: "#f0e8c8", padding: "0.5rem 0.7rem", fontSize: "0.78rem", outline: "none", fontFamily: "inherit" },
  card:  { background: "#262014", border: "1px solid #3e3318", borderRadius: "10px" },
};
const CERT_COLORS = { ÉTABLI: "#4ade80", PROBABLE: "#d4ae52", HYPOTHÉTIQUE: "#f97316" };
const CNRS_COLORS = { HAUTE: "#4ade80", MOYENNE: "#d4ae52", FAIBLE: "#9c7c35" };

// Statuts de la file — référence
// "waiting"        prêt à traiter
// "processing"     en cours d'analyse
// "rate_limited"   cooldown rate-limit (avec nextRetryAt)
// "network_pause"  cooldown erreur réseau
// "timeout_pause"  cooldown timeout
// "too_big"        trop lourd (no retry)
// "stopped"        max retries dépassé
// "paused_manual"  stoppé manuellement
// "skipped"        ignoré par l'utilisateur
// "done"           traité avec succès
// "lost"           session précédente perdue

// ════════════════════════════════════════════════════════════
// APP
// ════════════════════════════════════════════════════════════
export default function App() {
  // ── État KB ──────────────────────────────────────────────
  const [kb,          setKb]          = useState([]);
  const [meta,        setMeta]        = useState({ total: 0, byAgent: {} });
  // ── État File ────────────────────────────────────────────
  const [queue,       setQueue]       = useState([]);
  const [queuePaused, setQueuePaused] = useState(false);
  const [prudentMode, setPrudentMode] = useState(false);
  const [awaitManual, setAwaitManual] = useState(false); // gate prudent A1
  const [schedDelay,  setSchedDelay]  = useState(0);
  const [schedCountdown, setSchedCountdown] = useState(0);
  const [processTick, setProcessTick] = useState(0); // relance le processeur après délai inter-fichiers
  // ── État UI ──────────────────────────────────────────────
  const [activeTab,   setActiveTab]   = useState("ingest");
  const [selected,    setSelected]    = useState(null);
  const [filterAgent, setFilterAgent] = useState("all");
  const [showGrouped, setShowGrouped] = useState(false);
  const [search,      setSearch]      = useState("");
  const [forcedAgent, setForcedAgent] = useState("auto");
  const [dragging,    setDragging]    = useState(false);
  const [importMsg,   setImportMsg]   = useState("");
  const [mergeDialog, setMergeDialog] = useState(null);
  const [endpoint,    setEndpoint]    = useState("/api/claude");
  const [settingsOpen,setSettingsOpen]= useState(false);
  const [synthResult, setSynthResult] = useState("");
  const [synthLoading,setSynthLoading]= useState(false);
  const [synthScope,  setSynthScope]  = useState("_all_");
  const [question,    setQuestion]    = useState("");
  const [answer,      setAnswer]      = useState("");
  const [answering,   setAnswering]   = useState(false);
  const [interrogMode,setInterrogMode]= useState("ia");
  const [lexQuery,    setLexQuery]    = useState("");
  const [lexResults,  setLexResults]  = useState(null);
  const [invData,     setInvData]     = useState(null);   // résultat buildInventory
  const [invPage,     setInvPage]     = useState(0);      // pagination table
  const [invFilter,   setInvFilter]   = useState("");     // filtre local dans table
  const [invBySrc,    setInvBySrc]    = useState(false);  // grouper par source
  const [ready,       setReady]       = useState(false);

  // ── Refs (évite les stale closures dans les effets) ──────
  const runningRef           = useRef(new Set());
  const nextItemAvailableRef = useRef(0); // timestamp : inter-file delay après succès
  const queuePausedRef       = useRef(false);
  const prudentModeRef       = useRef(false);
  const awaitManualRef       = useRef(false);
  const fileRef              = useRef(null);
  const importRef            = useRef(null);

  // Synchronise refs avec états
  useEffect(() => { queuePausedRef.current  = queuePaused;  }, [queuePaused]);
  useEffect(() => { prudentModeRef.current  = prudentMode;  }, [prudentMode]);
  useEffect(() => { awaitManualRef.current  = awaitManual;  }, [awaitManual]);

  // ── Init (async — IndexedDB) ──────────────────────────────
  useEffect(() => {
    const init = async () => {
      try {
        migrateV5();          // sync : ls v5 → ls v4
        await migrateToIDB(); // async : ls v4 → IDB
        const allEntries = await idbGetAll();
        if (allEntries.length > 0) {
          setKb(allEntries);
          setMeta({ total: allEntries.length, byAgent: allEntries.reduce((a, e) => { a[e.agentId] = (a[e.agentId] || 0) + 1; return a; }, {}) });
        }
        const savedEp  = localStorage.getItem(ENDPOINT_KEY);
        const savedQ   = safeJsonParse(localStorage.getItem(QUEUE_KEY), []);
        if (savedEp) setEndpoint(savedEp);
        if (Array.isArray(savedQ) && savedQ.length > 0) {
          const lost = savedQ.filter(i => ["waiting","processing"].includes(i.status)).map(i => ({
            id: newId(), file: { name: i.filename || "?", size: 0, type: "application/pdf" },
            agent: AGENTS.find(a => a.id === i.agentId) || AGENTS[1],
            status: "lost", retryCount: 0, maxRetries: MAX_RETRIES_RATE_LIMIT,
            lastErrorType: null, lastErrorMessage: "Session précédente — re-déposer ce fichier pour relancer l'analyse.",
            nextRetryAt: null, cooldownRemaining: 0, createdAt: Date.now(), updatedAt: Date.now(), result: null
          }));
          if (lost.length > 0) setQueue(lost);
        }
      } catch (e) {
        console.error("[Caucasus] Erreur init :", e);
      } finally {
        setReady(true);
      }
    };
    init();
  }, []);

  useEffect(() => {
    if (ready) localStorage.setItem(ENDPOINT_KEY, endpoint || "/api/claude");
  }, [endpoint, ready]);

  // ── persistKb — IndexedDB (illimité, remplace localStorage) ─
  const persistKb = useCallback((items) => {
    const entries  = items || [];
    const nextMeta = { total: entries.length, byAgent: entries.reduce((acc, e) => { acc[e.agentId] = (acc[e.agentId] || 0) + 1; return acc; }, {}) };
    setKb(entries);
    setMeta(nextMeta);
    try { localStorage.setItem(META_KEY, JSON.stringify(nextMeta)); } catch {}
    idbReplaceAll(entries).catch(e => console.warn("[Caucasus] IDB sync échec:", e));
  }, []);

  // ── persistQueue (métadonnées seulement) ─────────────────
  const persistQueue = useCallback((items) => {
    try {
      const slim = (items || []).filter(i => i.status !== "done" && i.status !== "skipped").map(i => ({
        id: i.id, filename: i.file?.name || "?", agentId: i.agent?.id,
        status: i.status, retryCount: i.retryCount || 0, error: i.lastErrorMessage || null
      }));
      localStorage.setItem(QUEUE_KEY, JSON.stringify(slim));
    } catch {}
  }, []);

  // ── callClaude ────────────────────────────────────────────
  const callClaude = useCallback(async (content, maxTokens = 5000) => {
    const controller = new AbortController();
    const timer      = setTimeout(() => controller.abort(), 120_000);
    try {
      const res  = await fetch(endpoint || "/api/claude", {
        method: "POST", signal: controller.signal,
        headers: { "content-type": "application/json" },
        body:    JSON.stringify({ content, system: SYS, maxTokens })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        // Vercel peut renvoyer { "error": { "statusCode": 413, "message": "..." } } — on extrait le texte
        const rawErr = data?.error;
        const errMsg = typeof rawErr === "string" ? rawErr
          : rawErr?.message || rawErr?.msg || (typeof rawErr === "object" ? JSON.stringify(rawErr) : null)
            || data?.message || `HTTP ${res.status}`;
        const err    = new Error(errMsg);
        err.status   = data?.status || res.status;
        err.errType  = data?.type || null;
        err.isRetry  = data?.retry || false;
        err.retryAfter = data?.retryAfter || null;
        throw err;
      }
      return String(data.text || "").trim();
    } catch (err) {
      if (err?.name === "AbortError") { const e = new Error("Timeout : requête > 120s."); e.name = "AbortError"; throw e; }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }, [endpoint]);

  // ── addFiles ──────────────────────────────────────────────
  const addFiles = useCallback((fileList, forced = forcedAgent) => {
    const now   = Date.now();
    const items = Array.from(fileList || []).map(file => {
      const mb    = file.size / 1024 / 1024;
      const agent = forced !== "auto" ? AGENTS.find(a => a.id === forced) || detectAgent(file.name) : detectAgent(file.name);
      const base  = { id: newId(), file, agent, retryCount: 0, maxRetries: MAX_RETRIES_RATE_LIMIT, lastErrorType: null, lastErrorMessage: null, nextRetryAt: null, cooldownRemaining: 0, createdAt: now, updatedAt: now, result: null };
      if (!/\.(pdf|png|jpg|jpeg|webp)$/i.test(file.name))
        return { ...base, status: "too_big", lastErrorMessage: "Format non accepté : PDF, PNG, JPG, WEBP." };
      if (mb > MAX_FILE_MB)
        return { ...base, status: "too_big", lastErrorMessage: `${fmtMb(file.size)} — dépasse la limite de ${MAX_FILE_MB} Mo. Maximum réel Vercel : 2.9 Mo (base64 +33%). Découper sur ilovepdf.com/split-pdf.` };
      return { ...base, status: "waiting", _warnSize: mb >= WARN_FILE_MB };
    });
    setQueue(prev => { const next = [...prev, ...items]; persistQueue(next); return next; });
    if (items.length > 0) setActiveTab("queue");
  }, [forcedAgent, persistQueue]);

  // ── processItem ───────────────────────────────────────────
  // Cœur de la logique anti-boucle : retry limité, cooldown par item
  const processItem = useCallback(async (item) => {
    setQueue(prev => prev.map(q => q.id === item.id ? { ...q, status: "processing", updatedAt: Date.now() } : q));
    try {
      const base64 = await toBase64(item.file);
      const block  = fileToContentBlock(item.file, base64);
      // Prudent mode : maxTokens réduit pour A1
      const maxTok = item.agent.id === "A1" ? (prudentModeRef.current ? 1800 : 3000) : 5000;
      const text   = await callClaude([block, { type: "text", text: item.agent.prompt }], maxTok);
      const mf     = parseMetaFields(text);
      const entry  = {
        id: newId(), agentId: item.agent.id, agentLabel: item.agent.label, agentName: item.agent.name,
        agentColor: item.agent.color, agentGroup: item.agent.group, filename: item.file.name,
        date: new Date().toLocaleDateString("fr-FR"), timestamp: Date.now(),
        content: text.slice(0, 24000), size: fmtMb(item.file.size),
        words: text.split(/\s+/).filter(Boolean).length, sourceGroup: extractSourceGroup(item.file.name),
        certitude: mf.certitude, pertinenceCNRS: mf.pertinenceCNRS, niveauPreuve: mf.niveauPreuve, justification: mf.justification
      };
      // Écrit dans IndexedDB puis met à jour le state (pas de troncature)
      idbPut(entry).catch(e => console.warn("[Caucasus] IDB put échec:", e));
      setKb(prev => {
        const updated  = [entry, ...prev];
        const nextMeta = { total: updated.length, byAgent: updated.reduce((a, e) => { a[e.agentId] = (a[e.agentId] || 0) + 1; return a; }, {}) };
        setMeta(nextMeta);
        try { localStorage.setItem(META_KEY, JSON.stringify(nextMeta)); } catch {}
        return updated;
      });
      setQueue(prev => {
        const next = prev.map(q => q.id === item.id ? { ...q, status: "done", result: entry, updatedAt: Date.now() } : q);
        persistQueue(next);
        return next;
      });
      // Délai inter-fichiers après succès
      nextItemAvailableRef.current = Date.now() + INTER_FILE_SUCCESS_MS;
      // Prudent mode A1 : stoppe la file jusqu'à validation manuelle
      if (prudentModeRef.current && item.agent.id === "A1") {
        setAwaitManual(true);
      }
    } catch (err) {
      const ei          = classifyError(err);
      const newCount    = (item.retryCount || 0) + 1;
      const maxR        = ei.maxRetries || 0;
      const exceeded    = !ei.canRetry || newCount > maxR;
      const finalMsg    = exceeded && ei.canRetry
        ? `Échec répété (${maxR} tentatives max) : découper le PDF en morceaux plus petits ou relancer manuellement.`
        : ei.userMessage;

      if (exceeded || ei.type === "too_big") {
        // ARRÊT DÉFINITIF — no retry automatique possible
        setQueue(prev => {
          const next = prev.map(q => q.id === item.id ? {
            ...q, status: ei.type === "too_big" ? "too_big" : "stopped",
            retryCount: newCount, maxRetries: maxR || newCount,
            lastErrorType: ei.type, lastErrorMessage: finalMsg,
            lastRawMessage: ei.rawMsg || "",
            cooldownRemaining: 0, updatedAt: Date.now()
          } : q);
          persistQueue(next);
          return next;
        });
      } else {
        // COOLDOWN — retry programmé
        const cdMs     = getCooldownMs(ei.type, item.agent.id);
        const nextRetry = Date.now() + cdMs;
        setQueue(prev => {
          const next = prev.map(q => q.id === item.id ? {
            ...q, status: queuePausedRef.current ? "paused_manual" : ei.sleepStatus,
            retryCount: newCount, maxRetries: maxR,
            lastErrorType: ei.type, lastErrorMessage: ei.userMessage,
            lastRawMessage: ei.rawMsg || "",
            nextRetryAt: nextRetry, cooldownRemaining: Math.ceil(cdMs / 1000),
            updatedAt: Date.now()
          } : q);
          persistQueue(next);
          return next;
        });
      }
    } finally {
      runningRef.current.delete(item.id);
    }
  }, [callClaude, persistQueue]);

  // ── Queue processor ───────────────────────────────────────
  // Déclenché par tout changement de queue, ready, queuePaused, awaitManual
  useEffect(() => {
    if (!ready || queuePaused || awaitManual) return;
    if (runningRef.current.size >= MAX_CONCURRENT) return;
    if (nextItemAvailableRef.current > Date.now()) return; // Respecte délai inter-fichiers
    const next = queue.find(i => i.status === "waiting");
    if (!next) return;
    runningRef.current.add(next.id);
    processItem(next);
  }, [queue, ready, processItem, queuePaused, awaitManual, processTick]);

  // ── Interval unifié ───────────────────────────────────────
  // Gère à la fois :
  //  (a) le déclenchement du processeur après le délai inter-fichiers
  //  (b) le décompte + réveil des items endormis (rate_limited, etc.)
  //  (c) l'affichage du compte à rebours du démarrage planifié
  useEffect(() => {
    const id = setInterval(() => {
      const now = Date.now();

      // (a) Délai inter-fichiers / démarrage planifié expiré → réveille le processeur
      if (nextItemAvailableRef.current > 0 && nextItemAvailableRef.current <= now) {
        nextItemAvailableRef.current = 0;
        setSchedCountdown(0);
        setProcessTick(t => t + 1); // ← CORRECTIF PRINCIPAL : relance le processeur de file
      } else if (nextItemAvailableRef.current > now) {
        setSchedCountdown(Math.ceil((nextItemAvailableRef.current - now) / 1000));
      }

      // (b) Décompte + réveil des items endormis
      setQueue(prev => {
        const hasSleepers = prev.some(i => ["rate_limited","network_pause","timeout_pause"].includes(i.status));
        if (!hasSleepers) return prev;
        let changed = false;
        const next = prev.map(i => {
          if (!["rate_limited","network_pause","timeout_pause"].includes(i.status)) return i;
          if (!i.nextRetryAt) return i;
          const rem = Math.max(0, Math.ceil((i.nextRetryAt - now) / 1000));
          if (rem === 0 && i.cooldownRemaining > 0) {
            changed = true;
            return { ...i, status: queuePausedRef.current ? "paused_manual" : "waiting", cooldownRemaining: 0, updatedAt: now };
          }
          if (rem !== i.cooldownRemaining) { changed = true; return { ...i, cooldownRemaining: rem }; }
          return i;
        });
        return changed ? next : prev;
      });
    }, 1000);
    return () => clearInterval(id);
  }, []); // refs utilisées → pas de dépendances d'état

  // ── Contrôles de la file ──────────────────────────────────
  const stopQueue = useCallback(() => {
    setQueuePaused(true);
    setAwaitManual(false);
    setQueue(prev => {
      const next = prev.map(i => {
        if (["waiting","rate_limited","network_pause","timeout_pause"].includes(i.status))
          return { ...i, status: "paused_manual", cooldownRemaining: 0, updatedAt: Date.now() };
        return i;
      });
      persistQueue(next);
      return next;
    });
  }, [persistQueue]);

  const resumeQueue = useCallback(() => {
    setQueuePaused(false);
    setAwaitManual(false);
    nextItemAvailableRef.current = 0;
    setQueue(prev => {
      const next = prev.map(i => i.status === "paused_manual" ? { ...i, status: "waiting", updatedAt: Date.now() } : i);
      persistQueue(next);
      return next;
    });
  }, [persistQueue]);

  // Planifier le démarrage dans N minutes
  const scheduleStart = useCallback((minutes) => {
    if (minutes <= 0) { nextItemAvailableRef.current = 0; setSchedCountdown(0); return; }
    nextItemAvailableRef.current = Date.now() + minutes * 60_000;
    setSchedCountdown(minutes * 60);
    setQueuePaused(false); // Lève la pause manuelle si active
    setQueue(prev => prev.map(i => i.status === "paused_manual" ? { ...i, status: "waiting", updatedAt: Date.now() } : i));
  }, [setQueue]);

  const clearQueue = useCallback(() => {
    if (!confirm("Vider la file d'attente ?\nLes documents déjà traités (Base) ne seront PAS supprimés.")) return;
    setQueue(prev => {
      const next = prev.filter(i => i.status === "done");
      persistQueue(next);
      return next;
    });
  }, [persistQueue]);

  const retryNow = useCallback((id) => {
    setQueue(prev => prev.map(i => i.id === id ? { ...i, status: "waiting", cooldownRemaining: 0, nextRetryAt: null, updatedAt: Date.now() } : i));
  }, []);

  const skipItem = useCallback((id) => {
    setQueue(prev => { const next = prev.map(i => i.id === id ? { ...i, status: "skipped", updatedAt: Date.now() } : i); persistQueue(next); return next; });
  }, [persistQueue]);

  const removeItem = useCallback((id) => {
    setQueue(prev => { const next = prev.filter(i => i.id !== id); persistQueue(next); return next; });
  }, [persistQueue]);

  const clearDone = useCallback(() => {
    setQueue(prev => { const next = prev.filter(i => !["done","skipped"].includes(i.status)); persistQueue(next); return next; });
  }, [persistQueue]);

  const changeQueueAgent = useCallback((id, agentId) => {
    setQueue(prev => prev.map(i => i.id === id ? { ...i, agent: AGENTS.find(a => a.id === agentId) || i.agent } : i));
  }, []);

  const processNext = useCallback(() => {
    setAwaitManual(false);
    nextItemAvailableRef.current = 0;
  }, []);

  const togglePrudentMode = useCallback(() => {
    setPrudentMode(v => {
      if (v) setAwaitManual(false); // Désactiver efface le gate
      return !v;
    });
  }, []);

  // ── Export ────────────────────────────────────────────────
  const exportTxt = useCallback(async () => {
    const text = kb.map(e => `${"=".repeat(60)}\n${e.agentLabel} — ${e.agentName}\nFichier : ${e.filename} | Date : ${e.date}\n${"=".repeat(60)}\n\n${e.content}`).join("\n\n\n");
    await downloadBlob("caucasus-philosophicus-kb.txt", text || "");
  }, [kb]);

  const exportJson = useCallback(async () => {
    await downloadBlob("caucasus-philosophicus-kb.json", JSON.stringify(kb, null, 2), "application/json;charset=utf-8");
  }, [kb]);

  // ── Import ────────────────────────────────────────────────
  const handleImportFile = async (file) => {
    setImportMsg("⏳ Lecture en cours…");
    try {
      const text = await file.text();
      let newEntries = [];
      if (file.name.toLowerCase().endsWith(".json"))      newEntries = parseJson(safeJsonParse(text, []));
      else if (file.name.toLowerCase().endsWith(".txt"))  newEntries = parseTxt(text);
      else { setImportMsg("⚠ Format non supporté — .txt ou .json uniquement."); return; }
      if (newEntries.length === 0) { setImportMsg("⚠ Aucune entrée reconnue."); return; }
      const existingIds = new Set(kb.map(e => e.id));
      const dupCount    = newEntries.filter(e => existingIds.has(e.id)).length;
      setMergeDialog({ newEntries, dupCount, filename: file.name });
      setImportMsg("");
    } catch (err) { setImportMsg(`⚠ Erreur : ${err?.message || "import impossible"}`); }
  };

  const confirmMerge = (mode) => {
    if (!mergeDialog) return;
    const { newEntries } = mergeDialog;
    let merged;
    if (mode === "replace") { merged = newEntries; }
    else { const inIds = new Set(newEntries.map(e => e.id)); merged = [...newEntries, ...kb.filter(e => !inIds.has(e.id))]; }
    persistKb(merged);
    setMergeDialog(null);
    setImportMsg(`✓ ${newEntries.length} sources ${mode === "replace" ? "importées (remplacement)" : "fusionnées"}.`);
    setTimeout(() => setImportMsg(""), 4000);
  };
  const cancelMerge = () => { setMergeDialog(null); setImportMsg(""); };

  // ── Source groups (synthèse) ──────────────────────────────
  const sourceGroups = useMemo(() => {
    const g = {};
    for (const e of kb) { const k = e.sourceGroup || extractSourceGroup(e.filename); if (!g[k]) g[k] = []; g[k].push(e); }
    return g;
  }, [kb]);

  // ── Synthèse ──────────────────────────────────────────────
  const synthesize = useCallback(async (type) => {
    if (kb.length === 0) return;
    setSynthLoading(true); setSynthResult("");
    try {
      let entries = synthScope !== "_all_" && sourceGroups[synthScope] ? sourceGroups[synthScope] : kb;
      if (type === "batch") {
        const BS = 10; const batches = []; for (let i = 0; i < entries.length; i += BS) batches.push(entries.slice(i, i + BS));
        const summs = []; let running = "";
        for (let b = 0; b < batches.length; b++) {
          const ctx = batches[b].map(e => `[${e.agentLabel} — ${e.filename}${e.certitude ? " | " + e.certitude : ""}]\n${e.content.slice(0, 900)}`).join("\n\n---\n\n");
          const s   = await callClaude(`LOT ${b+1}/${batches.length} (${batches[b].length} sources) :\n\n${ctx}\n\nRésume en 250 mots les apports, certitudes et lacunes de ce lot.`, 1200);
          summs.push(s); running += (running ? "\n\n" : "") + `══ LOT ${b+1}/${batches.length} ══\n${s}`; setSynthResult(running);
        }
        if (batches.length > 1) {
          const combined = summs.map((s, i) => `Lot ${i+1} :\n${s}`).join("\n\n---\n\n");
          const final    = await callClaude(`Synthèses de ${batches.length} lots :\n\n${combined}\n\nSYNTHÈSE FINALE : grandes conclusions, chaîne doctrinale, lacunes, certitudes vs hypothèses.`, 4000);
          setSynthResult(running + "\n\n══ SYNTHÈSE FINALE ══\n" + final);
        }
        return;
      }
      const kbText = entries.slice(0, 35).map(e => `[${e.agentLabel} — ${e.filename}${e.certitude ? " | " + e.certitude : ""}]\n${e.content.slice(0, 1600)}`).join("\n\n---\n\n");
      const prompts = {
        global:  `Extractions (${entries.length} sources) :\n\n${kbText}\n\nSYNTHÈSE GÉNÉRALE : lignes de force, connexions, lacunes. Distingue établi / probable / hypothétique.`,
        futurs:  `Extractions (${entries.length} sources) :\n\n${kbText}\n\nCHAÎNE DES FUTURS CONTINGENTS d'Aristote à l'Arménie. Maillons documentés vs supposés.`,
        cnrs:    `Extractions (${entries.length} sources) :\n\n${kbText}\n\nÉTAT DE L'ART pour le dossier CNRS d'Olivier D'Jeranian. Valorise les acquis sans masquer les risques.`,
        article: `Extractions (${entries.length} sources) :\n\n${kbText}\n\nPLAN D'ARTICLE sur la réception arménienne des futurs contingents. Thèse, sections, objections.`,
        source:  `Extractions source "${synthScope}" (${entries.length} fichiers) :\n\n${kbText}\n\nSYNTHÈSE PAR SOURCE : apports, cohérence, certitudes vs hypothèses, usage pour le CNRS.`,
      };
      setSynthResult(await callClaude(prompts[type] || prompts.global, 5000));
    } catch (err) { setSynthResult(`⚠ ${err?.message || "Erreur"}`); }
    finally { setSynthLoading(false); }
  }, [kb, callClaude, synthScope, sourceGroups]);

  // ── Interroger (mode IA) ──────────────────────────────────
  const askQuestion = useCallback(async () => {
    if (!question.trim() || answering || kb.length === 0) return;

    // Détection automatique d'une requête d'inventaire → traitement local
    if (isInventoryQuery(question)) {
      const inv = buildInventory(kb);
      setInvData(inv);
      setInvPage(0);
      setInvFilter("");
      setInterrogMode("inventory");
      setAnswer(
        `✅ Inventaire local généré sur ${inv.totalA1} entrées A1.\n` +
        `${inv.totalNotices} notices extraites — ${inv.uniqueCotes} cotes uniques — ${inv.nbSources} fichiers sources.\n\n` +
        `Les résultats sont affichés dans le tableau ci-dessous.\n` +
        `Pour une analyse Claude sur cet inventaire, passe en mode IA avec une question spécifique.`
      );
      return;
    }

    setAnswering(true);
    setAnswer(`🔍 Recherche en cours dans ${kb.length} entrées…`);
    try {
      const q       = question.trim();
      const results = searchKB(q, kb);
      const nTotal  = kb.length;
      const nFound  = results.length;

      if (nFound === 0) {
        setAnswer(
          `⚠ Aucune entrée pertinente trouvée dans les ${nTotal} entrées pour cette question.\n\n` +
          `• Essaie des termes plus courts (ex : "Aristote" plutôt que "aristotélicien")\n` +
          `• Utilise la Recherche lexicale pour voir ce qui est indexé\n` +
          `• Vérifie que les fichiers ont bien été ingérés (onglet Base)`
        );
        return;
      }

      // Sélection des 80 plus pertinentes avec diversité de sources (max 3 par fichier)
      const top = [];
      const perFile = {};
      for (const { e, score } of results) {
        const key = e.filename || e.id;
        if (!perFile[key]) perFile[key] = 0;
        if (perFile[key] < 3) { top.push({ e, score }); perFile[key]++; }
        if (top.length >= 80) break;
      }
      if (top.length < 80)
        for (const item of results)
          if (top.length < 80 && !top.find(t => t.e.id === item.e.id)) top.push(item);

      const ctx = top.map(({ e }) =>
        `[${e.agentLabel} — ${e.filename}${e.certitude ? " | " + e.certitude : ""}]\n${e.content.slice(0, 1400)}`
      ).join("\n\n---\n\n");

      const strictRules = `RÈGLES ABSOLUES :
1. Tu n'utilises QUE les fiches ci-dessus. Aucune information tirée de ta culture générale.
2. Pour chaque affirmation, cite le fichier source entre crochets [nom-du-fichier.pdf].
3. Si une information demandée n'est PAS dans les fiches, écris : "Non documenté dans la base."
4. Si la base est insuffisante, dis-le clairement — ne complète pas par des inférences.
5. Distingue : (a) "la fiche établit que…" / (b) "la fiche suggère que…" / (c) "non documenté."`;

      const prompt = `${strictRules}\n\nFiches transmises : ${top.length} sur ${nTotal} entrées (${nFound} pertinentes)\n\n${ctx}\n\nQuestion : ${q}`;
      const aiAnswer = await callClaude(prompt, 5000);
      setAnswer(
        `🔍 ${nTotal} entrées interrogées — ${nFound} pertinentes — ${top.length} transmises à Claude\n\n${aiAnswer}`
      );
    } catch (err) {
      setAnswer(`⚠ ${err?.message || "Erreur"}`);
    } finally {
      setAnswering(false);
    }
  }, [question, answering, kb, callClaude]);

  // ── Recherche lexicale locale (pas de Claude) ─────────────
  const runLexical = useCallback(() => {
    if (!lexQuery.trim() || kb.length === 0) return;
    const results = searchKB(lexQuery, kb);
    setLexResults(results);
  }, [lexQuery, kb]);

  const runInventory = useCallback(() => {
    const inv = buildInventory(kb);
    setInvData(inv);
    setInvPage(0);
    setInvFilter("");
  }, [kb]);

  const exportInvCSV = useCallback(() => {
    if (!invData) return;
    downloadBlob("inventaire-caucasus.csv", invToCSV(invData.notices), "text/csv;charset=utf-8");
  }, [invData]);

  const exportInvJSON = useCallback(() => {
    if (!invData) return;
    downloadBlob("inventaire-caucasus.json", JSON.stringify(invData.notices, null, 2), "application/json;charset=utf-8");
  }, [invData]);

  // ── Dérivés ───────────────────────────────────────────────
  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return kb.filter(e => filterAgent === "all" || e.agentId === filterAgent).filter(e => !q || e.filename.toLowerCase().includes(q) || e.content.toLowerCase().includes(q));
  }, [kb, search, filterAgent]);

  const groupedFiltered = useMemo(() => {
    if (!showGrouped) return null;
    const g = {}; for (const e of filtered) { const k = e.sourceGroup || extractSourceGroup(e.filename); if (!g[k]) g[k] = []; g[k].push(e); }
    return Object.entries(g).sort(([a], [b]) => a.localeCompare(b));
  }, [filtered, showGrouped]);

  const counts = useMemo(() => ({
    waiting:    queue.filter(i => i.status === "waiting").length,
    processing: queue.filter(i => i.status === "processing").length,
    done:       queue.filter(i => i.status === "done").length,
    error:      queue.filter(i => ["error","stopped","too_big"].includes(i.status)).length,
    sleeping:   queue.filter(i => ["rate_limited","network_pause","timeout_pause"].includes(i.status)).length,
    paused:     queue.filter(i => i.status === "paused_manual").length,
  }), [queue]);

  if (!ready) return <div style={{ ...S.page, alignItems: "center", justifyContent: "center" }}><div style={{ color: "#d4ae52" }}>Chargement…</div></div>;

  // ════════════════════════════════════════════════════════
  // RENDER
  // ════════════════════════════════════════════════════════
  return (
    <div style={S.page}>

      {/* HEADER */}
      <header style={S.hdr}>
        <div>
          <div style={S.sc}>Caucasus Philosophicus · Olivier D'Jeranian</div>
          <h1 style={S.h1}>Base de connaissances — ingestion par lot</h1>
          <div style={{ fontSize: "0.63rem", color: "#6e5422", marginTop: "0.2rem" }}>
            Endpoint : <span style={{ color: endpoint ? "#4ade80" : "#ef4444" }}>{endpoint || "non configuré"}</span>
            {" · "}MAX_CONCURRENT={MAX_CONCURRENT} · retry limité · niveaux épistémiques
          </div>
        </div>
        <div style={{ display: "flex", gap: "0.45rem", alignItems: "center", flexWrap: "wrap" }}>
          <Bdg color="#d4ae52">{kb.length} source{kb.length !== 1 ? "s" : ""}</Bdg>
          {counts.waiting    > 0 && <Bdg color="#d4ae52">⏳ {counts.waiting}</Bdg>}
          {counts.processing > 0 && <Bdg color="#818cf8">⚙️ {counts.processing}</Bdg>}
          {counts.sleeping   > 0 && <Bdg color="#f97316">⏸ {counts.sleeping}</Bdg>}
          {counts.paused     > 0 && <Bdg color="#7c6028">⏹ {counts.paused}</Bdg>}
          {counts.done       > 0 && <Bdg color="#4ade80">✓ {counts.done}</Bdg>}
          {counts.error      > 0 && <Bdg color="#ef4444">⚠ {counts.error}</Bdg>}
          <button style={S.btn} onClick={() => setSettingsOpen(v => !v)}>⚙ Réglages</button>
          {kb.length > 0 && <button style={S.btn} onClick={exportTxt}>⬇ TXT</button>}
          {kb.length > 0 && <button style={S.btn} onClick={exportJson}>⬇ JSON</button>}
          <button style={{ ...S.btn, borderColor: "#818cf850", color: "#818cf8" }} onClick={() => importRef.current?.click()}>⬆ Import</button>
          <input ref={importRef} type="file" accept=".txt,.json" style={{ display: "none" }}
            onChange={e => { if (e.target.files?.[0]) handleImportFile(e.target.files[0]); e.target.value = ""; }} />
        </div>
      </header>

      {/* SETTINGS */}
      {settingsOpen && (
        <div style={{ padding: "0.75rem 2rem", borderBottom: "1px solid #3e3318", background: "#1c1810", display: "flex", gap: "1rem", alignItems: "flex-end", flexWrap: "wrap" }}>
          <div style={{ flex: 1, minWidth: 260 }}>
            <div style={S.sc}>Route serveur</div>
            <input value={endpoint} onChange={e => setEndpoint(e.target.value)} placeholder="/api/claude" style={{ ...S.inp, width: "100%", marginTop: "0.35rem" }} />
            <div style={{ fontSize: "0.65rem", color: "#6e5422", marginTop: "0.3rem" }}>Garde <code>/api/claude</code> en production Vercel.</div>
          </div>
          <button style={{ ...S.btn, borderColor: "#ef444450", color: "#ef4444" }} onClick={() => {
            if (!confirm("Supprimer toute la base ?\nExportez d'abord en JSON (⬇ JSON) pour conserver vos données.")) return;
            idbClear().catch(() => {});
            persistKb([]); setSelected(null);
          }}>Vider la base</button>
          <button style={{ ...S.btn, borderColor: "#818cf850", color: "#818cf8" }} onClick={() => {
            alert("Les backups automatiques localStorage ne sont plus utilisés (la base est maintenant dans IndexedDB).\n\nPour restaurer, utilisez le bouton ⬆ Import avec un export JSON fait précédemment.");
          }}>⤴ Restaurer backup</button>
        </div>
      )}

      {/* IMPORT MSG */}
      {importMsg && (
        <div style={{ padding: "0.55rem 2rem", borderBottom: "1px solid #3e3318", background: "#201b11", fontSize: "0.75rem",
          color: importMsg.startsWith("✓") ? "#4ade80" : importMsg.startsWith("⏳") ? "#818cf8" : "#ef4444" }}>
          {importMsg}
        </div>
      )}

      {/* MERGE DIALOG */}
      {mergeDialog && (
        <div style={{ position: "fixed", inset: 0, background: "#000b", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 200 }}>
          <div style={{ ...S.card, padding: "1.8rem", maxWidth: 460, width: "90%", boxShadow: "0 8px 40px #0009" }}>
            <div style={{ ...S.sc, marginBottom: "0.9rem" }}>Import — {mergeDialog.filename}</div>
            <div style={{ fontSize: "0.85rem", color: "#d8c882", marginBottom: "0.5rem" }}><strong style={{ color: "#d4ae52" }}>{mergeDialog.newEntries.length}</strong> entrées détectées.</div>
            <div style={{ fontSize: "0.75rem", color: "#9c7c35", marginBottom: "0.35rem" }}>Base actuelle : {kb.length} entrées.</div>
            {mergeDialog.dupCount > 0 && <div style={{ fontSize: "0.73rem", color: "#f97316", marginBottom: "0.35rem" }}>⚠ {mergeDialog.dupCount} doublon(s) d'ID.</div>}
            <div style={{ fontSize: "0.7rem", color: "#6e5422", marginBottom: "1.4rem" }}>Backup automatique créé avant l'import.</div>
            <div style={{ display: "flex", gap: "0.6rem", flexWrap: "wrap" }}>
              <button style={{ ...S.btn, background: "#1a2a1a", borderColor: "#4ade8060", color: "#4ade80" }} onClick={() => confirmMerge("merge")}>Fusionner ({kb.length + mergeDialog.newEntries.length - mergeDialog.dupCount})</button>
              <button style={{ ...S.btn, background: "#1a1a2a", borderColor: "#818cf860", color: "#818cf8" }} onClick={() => confirmMerge("replace")}>Remplacer ({mergeDialog.newEntries.length})</button>
              <button style={{ ...S.btn, color: "#7c6028" }} onClick={cancelMerge}>Annuler</button>
            </div>
          </div>
        </div>
      )}

      {/* TABS */}
      <nav style={{ display: "flex", borderBottom: "1px solid #3e3318", padding: "0 2rem", background: "#1c1810", overflowX: "auto" }}>
        {[["ingest","📥 Ingérer"],["queue",`⚙️ File (${queue.length})`],["base",`📂 Base (${kb.length})`],["synth","🔗 Synthèse"],["ask","💬 Interroger"]].map(([id, label]) => (
          <button key={id} onClick={() => setActiveTab(id)} style={{ background: "none", border: "none", fontFamily: "inherit", borderBottom: activeTab === id ? "2px solid #d4ae52" : "2px solid transparent", color: activeTab === id ? "#d4ae52" : "#8a6c2c", padding: "0.68rem 1rem", cursor: "pointer", fontSize: "0.76rem", marginBottom: "-1px", whiteSpace: "nowrap" }}>{label}</button>
        ))}
      </nav>

      <main style={{ flex: 1, overflow: "auto", padding: "1.5rem 2rem" }}>

        {/* INGÉRER */}
        {activeTab === "ingest" && (
          <div style={{ maxWidth: 960, margin: "0 auto" }}>
            <SecTitle title="Étape 1 — Choisir l'agent" />
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill,minmax(165px,1fr))", gap: "0.5rem", marginBottom: "1.4rem" }}>
              <AgentBtn selected={forcedAgent === "auto"} icon="🤖" label="AUTO" name="Détection automatique" color="#d4ae52" onClick={() => setForcedAgent("auto")} />
              {AGENTS.map(a => <AgentBtn key={a.id} selected={forcedAgent === a.id} icon={a.icon} label={a.label} name={a.name} color={a.color} onClick={() => setForcedAgent(a.id)} />)}
            </div>
            <SecTitle title="Étape 2 — Déposer les PDF ou images" />
            <div style={{ fontSize: "0.68rem", color: "#7c6028", marginBottom: "0.8rem" }}>
              Limite : <strong style={{ color: "#d4ae52" }}>{MAX_FILE_MB} Mo</strong> par fichier (Vercel rejette au-delà — base64 +33%)
              {" · "}<span style={{ color: "#f97316" }}>Zone orange ≥ {WARN_FILE_MB} Mo</span> : découper en 20–25 pages recommandé
              {" · "}Séquentiel · Max 3 retries · Anti-boucle intégré · Niveaux épistémiques activés
            </div>
            <div
              onDrop={e => { e.preventDefault(); setDragging(false); addFiles(e.dataTransfer.files, forcedAgent); }}
              onDragOver={e => { e.preventDefault(); setDragging(true); }}
              onDragLeave={() => setDragging(false)}
              onClick={() => fileRef.current?.click()}
              style={{ border: `2px dashed ${dragging ? "#d4ae52" : "#504222"}`, borderRadius: 18, padding: "2.8rem 2rem", textAlign: "center", cursor: "pointer", background: dragging ? "#3e3318" : "#262014", transition: "all .18s" }}
            >
              <div style={{ fontSize: "2.6rem", marginBottom: "0.7rem" }}>{forcedAgent === "auto" ? "📂" : AGENTS.find(a => a.id === forcedAgent)?.icon || "📂"}</div>
              <div style={{ fontSize: "1.05rem", color: "#d4ae52" }}>Glisser les fichiers ici</div>
              <div style={{ fontSize: "0.78rem", color: "#9c7c35", marginTop: "0.25rem" }}>ou cliquer — PDF, PNG, JPG, WEBP</div>
              <input ref={fileRef} type="file" accept=".pdf,.png,.jpg,.jpeg,.webp" multiple style={{ display: "none" }} onChange={e => { if (e.target.files?.length) addFiles(e.target.files, forcedAgent); e.target.value = ""; }} />
            </div>
          </div>
        )}

        {/* FILE */}
        {activeTab === "queue" && (
          <div style={{ maxWidth: 980, margin: "0 auto" }}>
            <div style={{ display: "flex", justifyContent: "space-between", gap: "1rem", alignItems: "center", marginBottom: "0.9rem", flexWrap: "wrap" }}>
              <SecTitle title={`${queue.length} document${queue.length !== 1 ? "s" : ""} — MAX_CONCURRENT=${MAX_CONCURRENT} — retry limité`} />
              <div style={{ display: "flex", gap: "0.4rem" }}>
                {counts.done > 0 && <button style={S.btn} onClick={clearDone}>Effacer traités</button>}
                <button style={S.btn} onClick={() => setActiveTab("ingest")}>+ Ajouter</button>
              </div>
            </div>

            {/* Panneau contrôle de la file */}
            <div style={{ ...S.card, padding: "0.8rem 1.1rem", marginBottom: "1rem", borderColor: "#5c4c26" }}>
              <div style={{ ...S.sc, marginBottom: "0.55rem" }}>Contrôle de la file</div>
              <div style={{ display: "flex", gap: "0.5rem", flexWrap: "wrap", alignItems: "center" }}>
                {!queuePaused
                  ? <button style={{ ...S.btn, color: "#f97316", borderColor: "#f9731660" }} onClick={stopQueue}>⏹ Stopper la file</button>
                  : <button style={{ ...S.btn, color: "#4ade80", borderColor: "#4ade8060" }} onClick={resumeQueue}>▶ Reprendre</button>
                }
                <button style={S.btn} onClick={clearQueue}>🗑 Vider la file</button>
                <button style={{ ...S.btn, borderColor: prudentMode ? "#818cf8" : "#3e3318", color: prudentMode ? "#818cf8" : "#7c6028" }} onClick={togglePrudentMode}>
                  🔒 Mode prudent A1 {prudentMode ? "ON" : "OFF"}
                </button>
              </div>

              {/* Démarrage planifié */}
              <div style={{ marginTop: "0.6rem", display: "flex", gap: "0.5rem", alignItems: "center", flexWrap: "wrap" }}>
                <span style={{ ...S.sc, color: "#7c6028" }}>Planifier dans :</span>
                {[2, 5, 10, 20].map(min => (
                  <button key={min} style={{ ...S.btn, fontSize: "0.65rem", padding: "0.22rem 0.55rem" }}
                    onClick={() => { setSchedDelay(min); scheduleStart(min); }}>
                    {min} min
                  </button>
                ))}
                {schedCountdown > 0 && (
                  <span style={{ fontSize: "0.72rem", color: "#818cf8", display: "flex", alignItems: "center", gap: "0.4rem" }}>
                    ⏱ Démarrage dans {schedCountdown >= 60 ? `${Math.floor(schedCountdown / 60)}m${schedCountdown % 60 > 0 ? String(schedCountdown % 60).padStart(2,"0") + "s" : ""}` : `${schedCountdown}s`}
                    <button style={{ ...S.btn, fontSize: "0.6rem", padding: "0.15rem 0.4rem", color: "#7c6028" }}
                      onClick={() => { nextItemAvailableRef.current = 0; setSchedCountdown(0); setSchedDelay(0); }}>
                      Annuler
                    </button>
                  </span>
                )}
              </div>

              {prudentMode && (
                <div style={{ fontSize: "0.68rem", color: "#818cf8", marginTop: "0.5rem", lineHeight: 1.45 }}>
                  Mode prudent : la file s'arrête après chaque document A1. maxTokens réduit à 1800. Cooldown A1 = 300s. Pour les catalogues : utiliser 1–2 pages par PDF si rate-limit récurrent.
                </div>
              )}
              {awaitManual && prudentMode && (
                <div style={{ marginTop: "0.6rem", display: "flex", alignItems: "center", gap: "0.75rem" }}>
                  <span style={{ fontSize: "0.72rem", color: "#818cf8" }}>⏸ Fichier A1 traité — file en attente de validation.</span>
                  <button style={{ ...S.btn, color: "#818cf8", borderColor: "#818cf860" }} onClick={processNext}>▶ Traiter le suivant</button>
                </div>
              )}
              {queuePaused && (
                <div style={{ fontSize: "0.68rem", color: "#f97316", marginTop: "0.45rem" }}>⏹ File manuellement stoppée. Cliquer "Reprendre" pour relancer.</div>
              )}

              {/* Explication rate-limit */}
              {counts.sleeping > 0 && (
                <div style={{ marginTop: "0.6rem", fontSize: "0.67rem", color: "#8a6c2c", borderTop: "1px solid #3e3318", paddingTop: "0.5rem", lineHeight: 1.5 }}>
                  <strong style={{ color: "#d4ae52" }}>Pause rate-limit</strong> = la limite Anthropic (tokens/min) est atteinte. Le code attend et réessaie automatiquement — c'est normal avec des catalogues scannés (gros PDF = beaucoup de tokens). Si ça se répète, utiliser "Planifier dans 5–10 min" pour laisser le quota se recharger, ou découper le PDF en 1–2 pages.
                </div>
              )}
            </div>

            {queue.length === 0
              ? <Empty text="File vide — retourne dans Ingérer pour déposer des fichiers." />
              : queue.map(item => <QueueItem key={item.id} item={item} onRetryNow={retryNow} onSkip={skipItem} onRemove={removeItem} onChangeAgent={changeQueueAgent} />)
            }
          </div>
        )}

        {/* BASE */}
        {activeTab === "base" && (
          <div style={{ display: "grid", gridTemplateColumns: "minmax(240px,300px) 1fr", gap: "1rem", minHeight: "calc(100vh - 190px)" }}>
            <aside style={{ display: "flex", flexDirection: "column", gap: "0.45rem", minHeight: 0 }}>
              <input value={search} onChange={e => setSearch(e.target.value)} placeholder="Rechercher…" style={S.inp} />
              <div style={{ display: "flex", gap: "0.4rem" }}>
                <select value={filterAgent} onChange={e => setFilterAgent(e.target.value)} style={{ ...S.inp, flex: 1, color: "#b09448" }}>
                  <option value="all">Tous ({kb.length})</option>
                  {AGENTS.map(a => <option key={a.id} value={a.id}>{a.label} — {a.name} ({meta.byAgent?.[a.id] || 0})</option>)}
                </select>
                <button title="Regrouper par source" onClick={() => setShowGrouped(v => !v)}
                  style={{ ...S.btn, padding: "0.38rem 0.6rem", borderColor: showGrouped ? "#d4ae52" : "#3e3318", color: showGrouped ? "#d4ae52" : "#7c6028" }}>⊞</button>
              </div>
              <div style={{ overflowY: "auto", flex: 1, display: "flex", flexDirection: "column", gap: "0.32rem" }}>
                {filtered.length === 0 ? <Empty text={kb.length === 0 ? "Aucune source ingérée." : "Aucun résultat."} />
                  : showGrouped && groupedFiltered
                    ? groupedFiltered.map(([group, entries]) => (
                        <div key={group}>
                          <div style={{ ...S.sc, padding: "0.45rem 0.3rem", color: "#7c6028", borderBottom: "1px solid #3e3318", marginBottom: "0.3rem" }}>{group} ({entries.length})</div>
                          {entries.map(e => <SourceCard key={e.id} entry={e} selected={selected?.id === e.id} onSelect={setSelected}
                            onDelete={() => {
                              idbDelete(e.id).catch(() => {});
                              const u = kb.filter(x => x.id !== e.id);
                              const nm = { total: u.length, byAgent: u.reduce((a,x) => { a[x.agentId]=(a[x.agentId]||0)+1; return a;},{}) };
                              setKb(u); setMeta(nm);
                              try { localStorage.setItem(META_KEY, JSON.stringify(nm)); } catch {}
                              if (selected?.id === e.id) setSelected(u[0] || null);
                            }} />)}
                        </div>
                      ))
                    : filtered.slice(0, LIST_DISPLAY).map(e => <SourceCard key={e.id} entry={e} selected={selected?.id === e.id} onSelect={setSelected}
                        onDelete={() => {
                          idbDelete(e.id).catch(() => {});
                          const u = kb.filter(x => x.id !== e.id);
                          const nm = { total: u.length, byAgent: u.reduce((a,x) => { a[x.agentId]=(a[x.agentId]||0)+1; return a;},{}) };
                          setKb(u); setMeta(nm);
                          try { localStorage.setItem(META_KEY, JSON.stringify(nm)); } catch {}
                          if (selected?.id === e.id) setSelected(u[0] || null);
                        }} />)
                }
                {/* Indicateur de troncature d'affichage */}
                {filtered.length > LIST_DISPLAY && !showGrouped && (
                  <div style={{ fontSize: "0.62rem", color: "#6e5422", textAlign: "center", padding: "0.4rem", borderTop: "1px solid #3e3318" }}>
                    {filtered.length - LIST_DISPLAY} source{filtered.length - LIST_DISPLAY > 1 ? "s" : ""} supplémentaire{filtered.length - LIST_DISPLAY > 1 ? "s" : ""} — affinez la recherche pour les voir
                  </div>
                )}
              </div>
            </aside>
            <article style={{ ...S.card, overflow: "auto", padding: selected ? "1.35rem" : 0 }}>
              {selected ? (
                <>
                  <div style={{ paddingBottom: "0.9rem", borderBottom: "1px solid #3e3318", marginBottom: "0.9rem" }}>
                    <div style={{ ...S.sc, color: selected.agentColor }}>{selected.agentLabel} — {selected.agentName}</div>
                    <div style={{ fontSize: "0.94rem", color: "#f0e8c8", fontStyle: "italic", marginTop: "0.26rem" }}>{selected.filename}</div>
                    <div style={{ fontSize: "0.62rem", color: "#8a6c2c", marginTop: "0.16rem" }}>
                      {selected.date} · {selected.words} mots · {selected.size}
                      {selected.sourceGroup && selected.sourceGroup !== selected.filename.replace(/\.[^.]+$/, "") && <> · Groupe : <span style={{ color: "#b09448" }}>{selected.sourceGroup}</span></>}
                    </div>
                    <div style={{ display: "flex", gap: "0.45rem", marginTop: "0.55rem", flexWrap: "wrap" }}>
                      {selected.certitude    && <MetaBdg label="Certitude" value={selected.certitude}      color={CERT_COLORS[selected.certitude] || "#9c7c35"} />}
                      {selected.pertinenceCNRS && <MetaBdg label="CNRS"    value={selected.pertinenceCNRS} color={CNRS_COLORS[selected.pertinenceCNRS] || "#9c7c35"} />}
                      {selected.niveauPreuve && <MetaBdg label="Preuve"    value={selected.niveauPreuve.replace(/_/g, " ").toLowerCase()} color="#818cf8" />}
                    </div>
                    {selected.justification && <div style={{ fontSize: "0.68rem", color: "#8a6c2c", marginTop: "0.45rem", fontStyle: "italic", borderLeft: "2px solid #3e3318", paddingLeft: "0.65rem", lineHeight: 1.5 }}>{selected.justification}</div>}
                  </div>
                  <div style={{ fontSize: "0.82rem", lineHeight: 1.85, color: "#d8c882", whiteSpace: "pre-wrap" }}>{selected.content}</div>
                </>
              ) : <Empty text="Sélectionne une source." />}
            </article>
          </div>
        )}

        {/* SYNTHÈSE */}
        {activeTab === "synth" && (
          <div style={{ maxWidth: 960, margin: "0 auto" }}>
            {kb.length === 0 ? <Empty text="Ingère d'abord des sources." /> : (
              <>
                <SecTitle title={`Synthèse — ${kb.length} source${kb.length !== 1 ? "s" : ""}`} />
                <div style={{ display: "flex", gap: "0.7rem", alignItems: "center", margin: "0.8rem 0 1.3rem", flexWrap: "wrap" }}>
                  <span style={{ ...S.sc, color: "#7c6028" }}>Périmètre :</span>
                  <select value={synthScope} onChange={e => setSynthScope(e.target.value)} style={{ ...S.inp, fontSize: "0.72rem" }}>
                    <option value="_all_">Tout le corpus ({kb.length})</option>
                    {Object.entries(sourceGroups).filter(([, v]) => v.length > 1).map(([g, v]) => <option key={g} value={g}>{g} ({v.length})</option>)}
                  </select>
                </div>
                <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(195px,1fr))", gap: "0.65rem", marginBottom: "1.4rem" }}>
                  <SynthBtn icon="🗺"  label="Synthèse générale"  desc="Forces, lacunes, certitudes"     onClick={() => synthesize("global")}  disabled={synthLoading} />
                  <SynthBtn icon="⛓️" label="Futurs contingents" desc="Aristote → Arménie"              onClick={() => synthesize("futurs")}  disabled={synthLoading} />
                  <SynthBtn icon="🎯"  label="État de l'art CNRS" desc="Stratégie de dossier"            onClick={() => synthesize("cnrs")}    disabled={synthLoading} />
                  <SynthBtn icon="✍️" label="Plan d'article"     desc="Thèse, sections, objections"     onClick={() => synthesize("article")} disabled={synthLoading} />
                  <SynthBtn icon="📦"  label="Synthèse par lots"  desc={`Progressive — ${kb.length} sources`} onClick={() => synthesize("batch")} disabled={synthLoading} />
                  {synthScope !== "_all_" && <SynthBtn icon="🔬" label="Par source" desc={`"${synthScope}"`} onClick={() => synthesize("source")} disabled={synthLoading} />}
                </div>
                {synthLoading && <Empty text="⚙️ Analyse en cours…" color="#818cf8" />}
                {synthResult && (
                  <div style={{ position: "relative" }}>
                    <ResultBox text={synthResult} />
                    <button style={{ ...S.btn, position: "absolute", top: "0.65rem", right: "0.65rem", fontSize: "0.65rem" }} onClick={() => downloadBlob("synthese-caucasus.txt", synthResult)}>⬇ Exporter</button>
                  </div>
                )}
              </>
            )}
          </div>
        )}

        {/* INTERROGER */}
        {activeTab === "ask" && (
          <div style={{ maxWidth: 980, margin: "0 auto" }}>
            {kb.length === 0 ? <Empty text="Ingère d'abord des sources." /> : (
              <>
                {/* Diagnostic Base */}
                <div style={{ ...S.card, padding: "0.75rem 1.1rem", marginBottom: "1rem", borderColor: "#3e3318" }}>
                  <div style={{ ...S.sc, marginBottom: "0.45rem" }}>Diagnostic Base</div>
                  <div style={{ fontSize: "0.72rem", color: "#d8c882", display: "flex", gap: "1.2rem", flexWrap: "wrap" }}>
                    <span><strong style={{ color: "#d4ae52" }}>{kb.length}</strong> entrées totales</span>
                    {Object.entries(meta.byAgent || {}).sort(([,a],[,b])=>b-a).map(([id,n]) => {
                      const ag = AGENTS.find(a => a.id === id);
                      return <span key={id} style={{ color: ag?.color || "#9c7c35" }}>{id} : {n}</span>;
                    })}
                  </div>
                </div>

                {/* Sélecteur de mode */}
                <div style={{ display: "flex", gap: "0.5rem", marginBottom: "1rem", flexWrap: "wrap" }}>
                  <button onClick={() => { setInterrogMode("ia"); setLexResults(null); }}
                    style={{ ...S.btn, borderColor: interrogMode === "ia" ? "#d4ae52" : "#3e3318", color: interrogMode === "ia" ? "#d4ae52" : "#7c6028" }}>
                    🤖 Recherche IA
                  </button>
                  <button onClick={() => { setInterrogMode("lexical"); setAnswer(""); }}
                    style={{ ...S.btn, borderColor: interrogMode === "lexical" ? "#818cf8" : "#3e3318", color: interrogMode === "lexical" ? "#818cf8" : "#7c6028" }}>
                    🔤 Recherche lexicale
                  </button>
                  <button onClick={() => { setInterrogMode("inventory"); runInventory(); }}
                    style={{ ...S.btn, borderColor: interrogMode === "inventory" ? "#4ade80" : "#3e3318", color: interrogMode === "inventory" ? "#4ade80" : "#7c6028" }}>
                    📋 Inventaire exhaustif
                  </button>
                </div>

                {/* MODE IA */}
                {interrogMode === "ia" && (
                  <>
                    <div style={{ fontSize: "0.67rem", color: "#7c6028", marginBottom: "0.7rem" }}>
                      Recherche dans <strong style={{ color: "#d4ae52" }}>{kb.length}</strong> entrées par fréquence — 80 plus pertinentes transmises à Claude — réponses strictement fondées sur les fiches
                    </div>
                    <div style={{ display: "flex", flexWrap: "wrap", gap: "0.4rem", marginBottom: "0.9rem" }}>
                      {["Quels manuscrits contiennent le De interpretatione ?","Quels termes arméniens pour δύναμις ?","Position d'Eznik sur le destin ?","Lacunes éditoriales prioritaires ?","Hypothèses les moins solidement établies ?"].map(q => (
                        <button key={q} style={{ ...S.btn, borderRadius: 20, color: "#b09448" }} onClick={() => setQuestion(q)}>{q}</button>
                      ))}
                    </div>
                    <div style={{ display: "flex", gap: "0.55rem", marginBottom: "1.2rem" }}>
                      <input value={question} onChange={e => setQuestion(e.target.value)}
                        onKeyDown={e => { if (e.key === "Enter") askQuestion(); }}
                        placeholder="Pose une question sur le corpus…" style={{ ...S.inp, flex: 1 }} />
                      <button style={{ ...S.btn, minWidth: 72 }} disabled={answering || !question.trim()} onClick={askQuestion}>
                        {answering ? "⚙️" : "→"}
                      </button>
                    </div>
                    {answering && <Empty text="⚙️ Recherche dans le corpus…" color="#818cf8" />}
                    {answer && <ResultBox text={answer} />}
                  </>
                )}

                {/* MODE LEXICAL */}
                {interrogMode === "lexical" && (
                  <>
                    <div style={{ fontSize: "0.67rem", color: "#7c6028", marginBottom: "0.7rem" }}>
                      Recherche instantanée dans <strong style={{ color: "#818cf8" }}>{kb.length}</strong> entrées — sans IA — classée par fréquence — cliquer une entrée pour l'ouvrir dans la Base
                    </div>
                    <div style={{ display: "flex", gap: "0.55rem", marginBottom: "0.9rem" }}>
                      <input value={lexQuery} onChange={e => setLexQuery(e.target.value)}
                        onKeyDown={e => { if (e.key === "Enter") runLexical(); }}
                        placeholder="Mots-clés : Aristote, David, Organon, cote, folio…" style={{ ...S.inp, flex: 1 }} />
                      <button style={{ ...S.btn, color: "#818cf8", borderColor: "#818cf860", minWidth: 72 }}
                        disabled={!lexQuery.trim()} onClick={runLexical}>Chercher</button>
                    </div>
                    {lexResults !== null && (
                      <div>
                        <div style={{ fontSize: "0.7rem", color: lexResults.length > 0 ? "#4ade80" : "#f97316", marginBottom: "0.6rem" }}>
                          {lexResults.length > 0
                            ? `✓ ${lexResults.length} entrée${lexResults.length > 1 ? "s" : ""} sur ${kb.length} contiennent ces termes`
                            : `Aucun résultat dans ${kb.length} entrées — essaie un terme plus court`}
                        </div>
                        <div style={{ display: "flex", flexDirection: "column", gap: "0.35rem", maxHeight: "60vh", overflowY: "auto" }}>
                          {lexResults.slice(0, 200).map(({ e, score }) => (
                            <div key={e.id} style={{ ...S.card, padding: "0.6rem 0.8rem", cursor: "pointer" }}
                              onClick={() => { setActiveTab("base"); setSelected(e); }}>
                              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "0.5rem" }}>
                                <div style={{ minWidth: 0 }}>
                                  <div style={{ fontSize: "0.55rem", color: AGENTS.find(a => a.id === e.agentId)?.color || "#9c7c35", textTransform: "uppercase", letterSpacing: "0.2em" }}>{e.agentLabel}</div>
                                  <div style={{ fontSize: "0.78rem", color: "#d8c882", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{e.filename}</div>
                                  <div style={{ fontSize: "0.62rem", color: "#7c6028", marginTop: "0.1rem" }}>{e.date} · {e.words} mots</div>
                                </div>
                                <div style={{ fontSize: "0.6rem", color: "#818cf8", background: "#818cf818", border: "1px solid #818cf840", borderRadius: 4, padding: "0.1rem 0.4rem", flexShrink: 0 }}>
                                  ×{score}
                                </div>
                              </div>
                              <div style={{ fontSize: "0.65rem", color: "#9c7c35", marginTop: "0.3rem", lineHeight: 1.4, overflow: "hidden", maxHeight: "2.8em" }}>
                                {e.content.slice(0, 180)}…
                              </div>
                            </div>
                          ))}
                          {lexResults.length > 200 && (
                            <div style={{ fontSize: "0.65rem", color: "#7c6028", textAlign: "center", padding: "0.4rem" }}>
                              + {lexResults.length - 200} résultats supplémentaires — affiner les termes pour les voir
                            </div>
                          )}
                        </div>
                      </div>
                    )}
                  </>
                )}

                {/* MODE INVENTAIRE EXHAUSTIF */}
                {interrogMode === "inventory" && (() => {
                  const inv = invData;
                  if (!inv) return <Empty text="Génération de l'inventaire…" color="#4ade80" />;
                  const INV_PAGE_SIZE = 100;
                  const filtered = inv.notices.filter(n => {
                    if (!invFilter.trim()) return true;
                    const q = invFilter.toLowerCase();
                    return Object.values(n).some(v => String(v || "").toLowerCase().includes(q));
                  });
                  const groups = invBySrc
                    ? Object.entries(filtered.reduce((acc, n) => { (acc[n._source] = acc[n._source] || []).push(n); return acc; }, {})).sort(([a],[b])=>a.localeCompare(b))
                    : null;
                  const paged = !invBySrc ? filtered.slice(invPage * INV_PAGE_SIZE, (invPage + 1) * INV_PAGE_SIZE) : null;
                  const totalPages = Math.ceil(filtered.length / INV_PAGE_SIZE);
                  return (
                    <>
                      {/* Stats header */}
                      <div style={{ ...S.card, padding: "0.75rem 1.1rem", marginBottom: "0.9rem", borderColor: "#4ade8040" }}>
                        <div style={{ display: "flex", gap: "1.5rem", flexWrap: "wrap", alignItems: "center" }}>
                          <span style={{ fontSize: "0.72rem", color: "#4ade80" }}>✓ Inventaire local généré</span>
                          <span style={{ fontSize: "0.72rem", color: "#d8c882" }}><strong style={{ color: "#d4ae52" }}>{inv.totalA1}</strong> entrées A1</span>
                          <span style={{ fontSize: "0.72rem", color: "#d8c882" }}><strong style={{ color: "#d4ae52" }}>{inv.totalNotices}</strong> notices extraites</span>
                          <span style={{ fontSize: "0.72rem", color: "#d8c882" }}><strong style={{ color: "#d4ae52" }}>{inv.uniqueCotes}</strong> cotes uniques</span>
                          <span style={{ fontSize: "0.72rem", color: "#d8c882" }}><strong style={{ color: "#d4ae52" }}>{inv.nbSources}</strong> fichiers sources</span>
                        </div>
                        <div style={{ display: "flex", gap: "0.5rem", marginTop: "0.6rem", flexWrap: "wrap" }}>
                          <button style={{ ...S.btn, color: "#4ade80", borderColor: "#4ade8060", fontSize: "0.65rem" }} onClick={exportInvCSV}>⬇ CSV</button>
                          <button style={{ ...S.btn, color: "#818cf8", borderColor: "#818cf860", fontSize: "0.65rem" }} onClick={exportInvJSON}>⬇ JSON</button>
                          <button style={{ ...S.btn, borderColor: invBySrc ? "#d4ae52" : "#3e3318", color: invBySrc ? "#d4ae52" : "#7c6028", fontSize: "0.65rem" }}
                            onClick={() => setInvBySrc(v => !v)}>
                            {invBySrc ? "📁 Par source ON" : "📁 Par source"}
                          </button>
                          <button style={{ ...S.btn, fontSize: "0.65rem" }} onClick={runInventory}>↺ Régénérer</button>
                        </div>
                      </div>

                      {/* Filtre */}
                      <input value={invFilter} onChange={e => { setInvFilter(e.target.value); setInvPage(0); }}
                        placeholder="Filtrer dans l'inventaire (cote, fonds, datation…)" style={{ ...S.inp, width: "100%", marginBottom: "0.75rem" }} />

                      {inv.totalNotices === 0 ? (
                        <Empty text="Aucune notice extraite — vérifier que les fiches A1 contiennent des champs COTE: | FONDS: | DATATION:" color="#f97316" />
                      ) : invBySrc && groups ? (
                        /* Vue par source */
                        <div style={{ maxHeight: "65vh", overflowY: "auto", display: "flex", flexDirection: "column", gap: "0.6rem" }}>
                          {groups.map(([src, notices]) => (
                            <div key={src} style={{ ...S.card, padding: "0.6rem 0.8rem" }}>
                              <div style={{ ...S.sc, color: "#4ade80", marginBottom: "0.35rem" }}>
                                {src} <span style={{ color: "#6e5422" }}>({notices.length} notice{notices.length > 1 ? "s" : ""})</span>
                              </div>
                              {notices.slice(0, 20).map((n, i) => (
                                <div key={i} style={{ fontSize: "0.68rem", color: "#d8c882", borderBottom: "1px solid #2a2210", padding: "0.25rem 0" }}>
                                  <strong style={{ color: "#d4ae52" }}>{n.cote || "—"}</strong>
                                  {n.fonds && <span style={{ color: "#9c7c35" }}> · {n.fonds}</span>}
                                  {n.datation && <span style={{ color: "#7c6028" }}> · {n.datation}</span>}
                                  {n.contenu && <span style={{ color: "#b09448" }}> · {n.contenu.slice(0, 80)}{n.contenu.length > 80 ? "…" : ""}</span>}
                                </div>
                              ))}
                              {notices.length > 20 && <div style={{ fontSize: "0.6rem", color: "#6e5422", marginTop: "0.2rem" }}>+ {notices.length - 20} autres notices — exporter en CSV pour voir tout</div>}
                            </div>
                          ))}
                        </div>
                      ) : (
                        /* Vue tableau */
                        <div>
                          <div style={{ fontSize: "0.65rem", color: "#7c6028", marginBottom: "0.45rem" }}>
                            {filtered.length} notice{filtered.length > 1 ? "s" : ""} {invFilter ? `(filtrées sur ${inv.notices.length})` : ""} — page {invPage + 1}/{totalPages || 1}
                          </div>
                          <div style={{ overflowX: "auto", maxHeight: "60vh", overflowY: "auto" }}>
                            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "0.67rem" }}>
                              <thead>
                                <tr style={{ background: "#2a2210", position: "sticky", top: 0 }}>
                                  {["Cote","Fonds","Datation","Lieu","Contenu philosophique","Source"].map(h => (
                                    <th key={h} style={{ color: "#9c7c35", padding: "0.4rem 0.6rem", textAlign: "left", borderBottom: "1px solid #3e3318", whiteSpace: "nowrap" }}>{h}</th>
                                  ))}
                                </tr>
                              </thead>
                              <tbody>
                                {paged.map((n, i) => (
                                  <tr key={i} style={{ borderBottom: "1px solid #2a2210", background: i % 2 === 0 ? "#262014" : "#1e1a0e" }}>
                                    <td style={{ padding: "0.35rem 0.6rem", color: "#d4ae52", whiteSpace: "nowrap" }}>{n.cote || "—"}{n._occurrences > 1 ? <span style={{ color: "#f97316", marginLeft: "0.3rem" }} title={`Cote présente dans ${n._occurrences} sources`}>×{n._occurrences}</span> : null}</td>
                                    <td style={{ padding: "0.35rem 0.6rem", color: "#d8c882", maxWidth: 150, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{n.fonds || "—"}</td>
                                    <td style={{ padding: "0.35rem 0.6rem", color: "#9c7c35", whiteSpace: "nowrap" }}>{n.datation || "—"}</td>
                                    <td style={{ padding: "0.35rem 0.6rem", color: "#7c6028", maxWidth: 120, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{n.lieu_copie || "—"}</td>
                                    <td style={{ padding: "0.35rem 0.6rem", color: "#b09448", maxWidth: 250, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={n.contenu || ""}>{n.contenu || "—"}</td>
                                    <td style={{ padding: "0.35rem 0.6rem", color: "#6e5422", maxWidth: 180, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontSize: "0.58rem" }} title={n._source}>{n._source}</td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                          {totalPages > 1 && (
                            <div style={{ display: "flex", gap: "0.4rem", marginTop: "0.6rem", justifyContent: "center", flexWrap: "wrap" }}>
                              <button style={{ ...S.btn, fontSize: "0.65rem" }} disabled={invPage === 0} onClick={() => setInvPage(0)}>«</button>
                              <button style={{ ...S.btn, fontSize: "0.65rem" }} disabled={invPage === 0} onClick={() => setInvPage(p => p - 1)}>‹ Préc</button>
                              <span style={{ fontSize: "0.68rem", color: "#9c7c35", padding: "0.38rem 0.5rem" }}>{invPage + 1} / {totalPages}</span>
                              <button style={{ ...S.btn, fontSize: "0.65rem" }} disabled={invPage >= totalPages - 1} onClick={() => setInvPage(p => p + 1)}>Suiv ›</button>
                              <button style={{ ...S.btn, fontSize: "0.65rem" }} disabled={invPage >= totalPages - 1} onClick={() => setInvPage(totalPages - 1)}>»</button>
                            </div>
                          )}
                        </div>
                      )}
                    </>
                  );
                })()}
              </>
            )}
          </div>
        )}
      </main>
    </div>
  );
}

// ════════════════════════════════════════════════════════════
// COMPOSANTS
// ════════════════════════════════════════════════════════════
function Bdg({ children, color }) {
  return <div style={{ background: `${color}12`, border: `1px solid ${color}55`, borderRadius: 22, padding: "0.23rem 0.62rem", color, fontSize: "0.68rem" }}>{children}</div>;
}
function MetaBdg({ label, value, color }) {
  return <div style={{ background: `${color}18`, border: `1px solid ${color}55`, borderRadius: 5, padding: "0.15rem 0.5rem", fontSize: "0.6rem", color }}>{label} : {value}</div>;
}
function SecTitle({ title }) {
  return <div style={{ fontSize: "0.58rem", letterSpacing: "0.28em", color: "#9c7c35", textTransform: "uppercase", marginBottom: "0.65rem" }}>{title}</div>;
}
function AgentBtn({ selected, icon, label, name, color, onClick }) {
  return (
    <button onClick={onClick} style={{ background: selected ? `${color}18` : "#2e2618", border: `1px solid ${selected ? color : "#463d1e"}`, borderRadius: 10, padding: "0.78rem", cursor: "pointer", textAlign: "left", fontFamily: "inherit" }}>
      <div style={{ fontSize: "1.08rem", marginBottom: "0.28rem" }}>{icon}</div>
      <div style={{ fontSize: "0.58rem", letterSpacing: "0.28em", color, textTransform: "uppercase" }}>{label}</div>
      <div style={{ fontSize: "0.73rem", color: selected ? "#f0e8c8" : "#b09448", marginTop: "0.16rem", lineHeight: 1.25 }}>{name}</div>
    </button>
  );
}

// ── QueueItem — affiche le statut complet avec compteurs de retry
function QueueItem({ item, onRetryNow, onSkip, onRemove, onChangeAgent }) {
  const STATUS_INFO = {
    waiting:        { label: "En attente",              icon: "⏳", color: "#d4ae52" },
    processing:     { label: "Analyse…",                icon: "⚙️", color: "#818cf8" },
    rate_limited:   { label: "Pause rate-limit",        icon: "⏸", color: "#f97316" },
    network_pause:  { label: "Pause réseau",            icon: "📡", color: "#f97316" },
    timeout_pause:  { label: "Pause timeout",           icon: "⌛", color: "#f97316" },
    too_big:        { label: "Trop lourd",              icon: "📦", color: "#ef4444" },
    stopped:        { label: "Arrêté — échecs répétés", icon: "✗",  color: "#ef4444" },
    paused_manual:  { label: "Pause manuelle",          icon: "⏹", color: "#7c6028" },
    skipped:        { label: "Ignoré",                  icon: "→",  color: "#7c6028" },
    done:           { label: "Traité",                  icon: "✓",  color: "#4ade80" },
    lost:           { label: "Session précédente",      icon: "⚠", color: "#f97316" },
  };
  const info = STATUS_INFO[item.status] || { label: item.status, icon: "•", color: "#9c7c35" };
  const isSleeping = ["rate_limited","network_pause","timeout_pause"].includes(item.status);
  const canRetry   = ["stopped","too_big","paused_manual","lost"].includes(item.status) && item.status !== "too_big";
  const canSkip    = ["waiting","rate_limited","network_pause","timeout_pause","stopped","paused_manual","lost"].includes(item.status);
  // Calcule la fraction de cooldown écoulée pour la barre
  const totalCdSec = item.nextRetryAt && item.retryCount
    ? Math.ceil(getCooldownMs(item.lastErrorType, item.agent?.id) / 1000)
    : 180;
  const pct = isSleeping && item.cooldownRemaining > 0
    ? Math.max(2, ((totalCdSec - item.cooldownRemaining) / totalCdSec) * 100)
    : 100;

  return (
    <div style={{ background: "#262014", border: `1px solid ${info.color}55`, borderRadius: 10, padding: "0.9rem 1.05rem", marginBottom: "0.55rem" }}>
      <div style={{ display: "flex", justifyContent: "space-between", gap: "0.8rem", alignItems: "flex-start" }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ display: "flex", alignItems: "center", gap: "0.55rem", marginBottom: "0.25rem", flexWrap: "wrap" }}>
            <span>{info.icon}</span>
            <span style={{ color: info.color, fontSize: "0.78rem" }}>{info.label}</span>
            {item.retryCount > 0 && !["too_big","authentication_error","permission_error","quota_exhausted"].includes(item.lastErrorType) && (
              <span style={{ fontSize: "0.62rem", color: "#f97316", background: "#2a1500", padding: "0.1rem 0.4rem", borderRadius: 4, border: "1px solid #f9731640" }}>
                Tentative {item.retryCount}/{item.maxRetries || "?"}
              </span>
            )}
            <SizeBadge bytes={item.file?.size || 0} />
          </div>
          {/* Nom fichier */}
          <div style={{ color: "#d8c882", fontSize: "0.84rem", overflow: "hidden", whiteSpace: "nowrap", textOverflow: "ellipsis" }}>{item.file?.name || item.filename}</div>
          {/* Agent + changement */}
          <div style={{ display: "flex", gap: "0.5rem", alignItems: "center", flexWrap: "wrap", marginTop: "0.32rem" }}>
            <span style={{ color: item.agent?.color || "#9c7c35", fontSize: "0.62rem" }}>{item.agent?.icon} {item.agent?.label} — {item.agent?.name}</span>
            {item.status === "waiting" && (
              <select value={item.agent?.id} onChange={e => onChangeAgent(item.id, e.target.value)}
                style={{ background: "#2e2618", border: "1px solid #463d1e", borderRadius: 5, color: "#b09448", fontSize: "0.6rem", padding: "0.15rem 0.32rem", fontFamily: "inherit" }}>
                {AGENTS.map(a => <option key={a.id} value={a.id}>{a.label} — {a.name}</option>)}
              </select>
            )}
          </div>
          {/* Message erreur classifié */}
          {item.lastErrorMessage && (
            <div style={{ color: isSleeping ? "#f97316" : info.color, fontSize: "0.68rem", marginTop: "0.35rem", lineHeight: 1.45, wordBreak: "break-word" }}>
              {isSleeping ? `⏸ Tentative ${item.retryCount}/${item.maxRetries || "?"} — ${item.lastErrorMessage}` : item.lastErrorMessage}
            </div>
          )}
          {/* Message brut Anthropic (diagnostic) */}
          {item.lastRawMessage && item.lastRawMessage !== item.lastErrorMessage && (
            <div style={{ color: "#5a4a2a", fontSize: "0.58rem", marginTop: "0.18rem", fontFamily: "monospace", wordBreak: "break-word", lineHeight: 1.4 }}>
              ↳ {item.lastRawMessage.length > 220 ? item.lastRawMessage.slice(0, 220) + "…" : item.lastRawMessage}
            </div>
          )}
          {/* Compte à rebours + barre */}
          {isSleeping && item.cooldownRemaining > 0 && (
            <div style={{ marginTop: "0.45rem" }}>
              <div style={{ fontSize: "0.62rem", color: "#f97316", marginBottom: "0.22rem" }}>
                Prochain essai dans {item.cooldownRemaining}s
              </div>
              <div style={{ height: 3, background: "#3e3318", borderRadius: 2, overflow: "hidden" }}>
                <div style={{ height: "100%", background: "#f97316", width: `${pct}%`, transition: "width 1s linear" }} />
              </div>
            </div>
          )}
        </div>
        {/* Boutons d'action */}
        <div style={{ display: "flex", flexDirection: "column", gap: "0.35rem", flexShrink: 0 }}>
          {canRetry && (
            <button style={{ background: "#2e2618", border: "1px solid #d4ae5260", borderRadius: 6, color: "#d4ae52", padding: "0.22rem 0.55rem", cursor: "pointer", fontSize: "0.62rem", fontFamily: "inherit" }}
              onClick={() => onRetryNow(item.id)}>Réessayer</button>
          )}
          {canSkip && (
            <button style={{ background: "#2e2618", border: "1px solid #7c602860", borderRadius: 6, color: "#9c7c35", padding: "0.22rem 0.55rem", cursor: "pointer", fontSize: "0.62rem", fontFamily: "inherit" }}
              onClick={() => onSkip(item.id)}>Passer</button>
          )}
          {item.status !== "processing" && (
            <button style={{ background: "none", border: "none", color: "#6e5422", cursor: "pointer", fontSize: "0.75rem", padding: "0.1rem" }}
              onClick={() => onRemove(item.id)}>✕</button>
          )}
        </div>
      </div>
      {item.status === "processing" && (
        <div style={{ marginTop: "0.6rem", height: 3, background: "#3e3318", borderRadius: 2, overflow: "hidden" }}>
          <div style={{ height: "100%", width: "70%", background: "#818cf8", borderRadius: 2 }} />
        </div>
      )}
    </div>
  );
}

function SourceCard({ entry, selected, onSelect, onDelete }) {
  const cc = CERT_COLORS[entry.certitude] || "#9c7c35";
  return (
    <div onClick={() => onSelect(entry)} style={{ background: selected ? `${entry.agentColor}16` : "#262014", border: `1px solid ${selected ? entry.agentColor : "#3e3318"}`, borderRadius: 8, padding: "0.62rem", cursor: "pointer" }}>
      <div style={{ display: "flex", justifyContent: "space-between", gap: "0.4rem" }}>
        <div style={{ fontSize: "0.55rem", letterSpacing: "0.28em", color: entry.agentColor, textTransform: "uppercase" }}>{entry.agentLabel}</div>
        <div style={{ display: "flex", gap: "0.3rem", alignItems: "center" }}>
          {entry.certitude && <span style={{ fontSize: "0.52rem", color: cc, background: `${cc}20`, padding: "0.05rem 0.3rem", borderRadius: 4 }}>{entry.certitude}</span>}
          <button onClick={e => { e.stopPropagation(); onDelete(); }} style={{ background: "none", border: "none", color: "#6e5422", cursor: "pointer", fontSize: "0.7rem", padding: 0 }}>✕</button>
        </div>
      </div>
      <div style={{ fontSize: "0.72rem", color: "#d8c882", marginTop: "0.13rem", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{entry.filename}</div>
      <div style={{ fontSize: "0.59rem", color: "#7c6028", marginTop: "0.12rem" }}>
        {entry.date} · {entry.words} mots
        {entry.pertinenceCNRS && <span style={{ color: CNRS_COLORS[entry.pertinenceCNRS] || "#9c7c35" }}> · CNRS {entry.pertinenceCNRS}</span>}
      </div>
    </div>
  );
}
function SynthBtn({ icon, label, desc, onClick, disabled }) {
  return (
    <button disabled={disabled} onClick={onClick} style={{ background: "#262014", border: "1px solid #3e3318", borderRadius: 10, padding: "1rem", textAlign: "left", cursor: disabled ? "wait" : "pointer", opacity: disabled ? 0.55 : 1, fontFamily: "inherit" }}>
      <div style={{ fontSize: "1.35rem", marginBottom: "0.35rem" }}>{icon}</div>
      <div style={{ color: "#d4ae52", fontSize: "0.84rem" }}>{label}</div>
      <div style={{ color: "#9c7c35", fontSize: "0.68rem", marginTop: "0.18rem" }}>{desc}</div>
    </button>
  );
}
function Empty({ text, color = "#7c6028" }) {
  return <div style={{ background: "#262014", border: "1px solid #3e3318", borderRadius: 10, minHeight: 100, display: "flex", alignItems: "center", justifyContent: "center", padding: "1.2rem", color, fontSize: "0.8rem", textAlign: "center" }}>{text}</div>;
}
function ResultBox({ text }) {
  return <div style={{ background: "#262014", border: "1px solid #3e3318", borderRadius: 10, padding: "1.25rem", color: "#d8c882", fontSize: "0.82rem", lineHeight: 1.85, whiteSpace: "pre-wrap" }}>{text}</div>;
}

// Badge taille avec code couleur :
//  < 5 Mo  → gris (normal)
//  5–10 Mo → orange (zone de risque)
// >10 Mo   → rouge (bloqué par Vercel)
function SizeBadge({ bytes }) {
  if (!bytes || bytes <= 0) return null;
  const mb = bytes / 1024 / 1024;
  let color = "#7c6028"; let title = "";
  if (mb >= MAX_FILE_MB) {
    color = "#ef4444"; title = `${fmtMb(bytes)} — TROP LOURD : sera rejeté par Vercel (max 2.9 Mo)`;
  } else if (mb >= WARN_FILE_MB) {
    color = "#f97316"; title = `${fmtMb(bytes)} — zone orange : proche de la limite Vercel (2.9 Mo). Découper en 20–25 pages.`;
  } else {
    title = fmtMb(bytes);
  }
  return (
    <span title={title} style={{
      fontSize: "0.62rem", color,
      background: mb >= WARN_FILE_MB ? `${color}18` : "transparent",
      border:     mb >= WARN_FILE_MB ? `1px solid ${color}50` : "none",
      borderRadius: 4, padding: mb >= WARN_FILE_MB ? "0.05rem 0.35rem" : 0,
      cursor: "default"
    }}>
      {mb >= WARN_FILE_MB && "⚠ "}{fmtMb(bytes)}
    </span>
  );
}
