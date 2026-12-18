const MODEL = process.env.GEMINI_MODEL || "gemini-3.8-flash";
const MAX_MESSAGE_CHARS = 2400;
const MAX_HISTORY_MESSAGES = 20;
const MAX_HISTORY_CHARS = 1400;
const MAX_CALLS = 6;
const RATE_WINDOW_MS = 60_000;
const RATE_LIMIT = 18;

// Best-effort per-instance limiter. For a public deployment, pair this with a
// durable edge/database rate limiter because serverless instances are ephemeral.
const rateBuckets = new Map();

const SAFE_MODULES = new Set([
  "Armor Status", "Potions", "Inventory HUD", "Cooldowns", "Watermark",
  "Keybinds", "Info HUD", "GPS", "Scoreboard HUD", "ARTICRAFT Chat",
  "Emotes", "Hit Indicator", "Notifications", "Hotbar", "Crosshair",
  "Animations", "Aspect Ratio", "View Model", "Hit Sounds", "China Hat",
  "Particles", "Jump Circles", "Item Physics", "Hit Color", "Hit Wave",
  "Hit Bubble", "Full Bright", "Block Overlay", "Hand Shaders", "Trails",
  "Nimb", "World Customizer", "AuraParticles", "Kill Effect", "Motion Blur",
  "Saturation ++", "Atmosphere", "Kinetic Lyrics", "Fake Player",
  "Loot Notifier", "Item Highlighter", "Streamer Mode", "Optimization", "Zoom",
  "Self Nametags", "Armor Durability", "Totem Sound",
]);

const SAFE_BOOLEAN_SETTINGS = new Set([
  "Opt Limit Render Distance", "Opt No Clouds", "Opt No Fog", "Opt Fast Weather", "Opt Entity Culling",
  "Opt Fast Items", "Opt Block Culling", "Opt Rain Particles", "Opt Fast Lighting",
  "Opt Fast HUD",
]);
const SAFE_NUMBER_SETTINGS = new Map([
  ["Opt Entity Dist", [8, 64]],
  ["Opt Items Dist", [8, 32]],
  ["Opt Block Dist", [8, 64]],
  ["Opt Max Render Distance", [4, 16]],
]);
const ALLOWED_FUNCTIONS = new Set([
  "get_modules", "get_module_status", "toggle_module", "set_modules_enabled", "get_current_config",
  "set_config", "apply_fps_profile", "get_game_information", "restore_previous_settings",
]);

const FUNCTION_DECLARATIONS = [
  {
    name: "get_modules",
    description: "Read the names and enabled states of modules currently visible and eligible for AI assistance. This does not change anything.",
    parameters: { type: "OBJECT", properties: {}, required: [] },
  },
  {
    name: "get_module_status",
    description: "Read the current state of one available module. This does not change anything.",
    parameters: {
      type: "OBJECT",
      properties: { module: { type: "STRING", description: "Exact English module identifier, for example Watermark or Armor Status." } },
      required: ["module"],
    },
  },
  {
    name: "toggle_module",
    description: "Enable or disable one fair-play, locally available visual, HUD or utility module. Call only when the user explicitly asks to enable or disable that exact module.",
    parameters: {
      type: "OBJECT",
      properties: {
        module: { type: "STRING", description: "Exact English module identifier from the available module list." },
        enabled: { type: "BOOLEAN", description: "True to enable, false to disable." },
      },
      required: ["module", "enabled"],
    },
  },
  {
    name: "set_modules_enabled",
    description: "Enable or disable all currently available fair-play modules in one operation. Use only when the user explicitly asks to turn all modules on or off. Restricted or unavailable modules are never included.",
    parameters: {
      type: "OBJECT",
      properties: { enabled: { type: "BOOLEAN", description: "True to enable all available fair-play modules; false to disable them." } },
      required: ["enabled"],
    },
  },
  {
    name: "get_current_config",
    description: "Read the current safe module states, optimization values and render distance. This does not change anything.",
    parameters: { type: "OBJECT", properties: {}, required: [] },
  },
  {
    name: "set_config",
    description: "Change one supported local visual or performance setting. Use only when the user explicitly asks to change/apply a setting. Never invent setting names.",
    parameters: {
      type: "OBJECT",
      properties: {
        key: { type: "STRING", description: "Allowed setting key: renderDistance, one of Opt Limit Render Distance/Opt No Clouds/Opt No Fog/Opt Fast Weather/Opt Entity Culling/Opt Fast Items/Opt Block Culling/Opt Rain Particles/Opt Fast Lighting/Opt Fast HUD, or Opt Entity Dist/Opt Items Dist/Opt Block Dist/Opt Max Render Distance." },
        value: { type: "STRING", description: "The requested value. Use true/false for boolean settings and a number for numeric settings." },
      },
      required: ["key", "value"],
    },
  },
  {
    name: "apply_fps_profile",
    description: "Apply a local FPS profile and save it. Call only when the user explicitly asks to apply an FPS profile. Profiles: balanced, competitive, ultra.",
    parameters: {
      type: "OBJECT",
      properties: { profile: { type: "STRING", enum: ["balanced", "competitive", "ultra"] } },
      required: ["profile"],
    },
  },
  {
    name: "get_game_information",
    description: "Read non-sensitive local game information such as Minecraft version, estimated FPS, render distance and singleplayer/multiplayer mode. This does not change anything.",
    parameters: { type: "OBJECT", properties: {}, required: [] },
  },
  {
    name: "restore_previous_settings",
    description: "Restore the local Minecraft and optimization settings captured before the last AI-applied configuration. Call only when the user explicitly asks to restore or undo the previous AI changes.",
    parameters: { type: "OBJECT", properties: {}, required: [] },
  },
];

function jsonError(message, status) {
  return Response.json({ ok: false, error: message }, {
    status,
    headers: { "Cache-Control": "no-store" },
  });
}

function rateLimit(request) {
  const forwarded = request.headers.get("x-nf-client-connection-ip")
    || request.headers.get("x-forwarded-for")?.split(",")[0]?.trim()
    || "unknown-client";
  const now = Date.now();
  const bucket = rateBuckets.get(forwarded) || { start: now, count: 0 };
  if (now - bucket.start >= RATE_WINDOW_MS) {
    bucket.start = now;
    bucket.count = 0;
  }
  bucket.count += 1;
  rateBuckets.set(forwarded, bucket);
  if (rateBuckets.size > 2000) {
    for (const [key, value] of rateBuckets) {
      if (now - value.start > RATE_WINDOW_MS * 2) rateBuckets.delete(key);
    }
  }
  return bucket.count <= RATE_LIMIT;
}

function safeHistory(input) {
  if (!Array.isArray(input)) return [];
  return input.slice(-MAX_HISTORY_MESSAGES).flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const role = entry.role === "model" ? "model" : entry.role === "user" ? "user" : null;
    const text = typeof entry.text === "string" ? entry.text.trim().slice(0, MAX_HISTORY_CHARS) : "";
    return role && text ? [{ role, parts: [{ text }] }] : [];
  });
}

function sanitizeCallPart(part, availableModules) {
  const call = part?.functionCall;
  if (!call || typeof call.name !== "string" || !ALLOWED_FUNCTIONS.has(call.name)) return null;
  const args = call.args && typeof call.args === "object" && !Array.isArray(call.args) ? call.args : {};
  let cleanArgs = {};
  switch (call.name) {
    case "get_modules":
    case "get_current_config":
    case "get_game_information":
    case "restore_previous_settings":
      cleanArgs = {};
      break;
    case "get_module_status": {
      const module = typeof args.module === "string" ? args.module.trim() : "";
      if (!SAFE_MODULES.has(module) || !availableModules.has(module)) return null;
      cleanArgs = { module };
      break;
    }
    case "toggle_module": {
      const module = typeof args.module === "string" ? args.module.trim() : "";
      if (!SAFE_MODULES.has(module) || !availableModules.has(module) || typeof args.enabled !== "boolean") return null;
      cleanArgs = { module, enabled: args.enabled };
      break;
    }
    case "set_modules_enabled": {
      if (typeof args.enabled !== "boolean") return null;
      cleanArgs = { enabled: args.enabled };
      break;
    }
    case "apply_fps_profile": {
      const profile = typeof args.profile === "string" ? args.profile.toLowerCase() : "";
      if (!["balanced", "competitive", "ultra"].includes(profile)) return null;
      cleanArgs = { profile };
      break;
    }
    case "set_config": {
      const key = typeof args.key === "string" ? args.key.trim() : "";
      if (key === "renderDistance") {
        const value = Number(args.value);
        if (!Number.isFinite(value)) return null;
        cleanArgs = { key, value: String(Math.max(4, Math.min(32, Math.round(value)))) };
      } else if (SAFE_BOOLEAN_SETTINGS.has(key)) {
        const raw = args.value;
        const value = raw === true || raw === "true" ? true : raw === false || raw === "false" ? false : null;
        if (value === null) return null;
        cleanArgs = { key, value: String(value) };
      } else if (SAFE_NUMBER_SETTINGS.has(key)) {
        const value = Number(args.value);
        if (!Number.isFinite(value)) return null;
        const [min, max] = SAFE_NUMBER_SETTINGS.get(key);
        cleanArgs = { key, value: String(Math.max(min, Math.min(max, value))) };
      } else return null;
      break;
    }
    default:
      return null;
  }
  const safePart = { functionCall: { name: call.name, args: cleanArgs } };
  // Gemini 2.5 may return a thought signature with a function call. Preserve it for
  // the subsequent functionResponse turn as required by the REST function-calling flow.
  if (typeof part.thoughtSignature === "string") safePart.thoughtSignature = part.thoughtSignature;
  return { part: safePart, action: { name: call.name, args: cleanArgs } };
}

function sanitizeJsonValue(value, depth = 0) {
  if (depth > 5) return null;
  if (value === null || typeof value === "boolean" || typeof value === "number") return value;
  if (typeof value === "string") return value.slice(0, 320);
  if (Array.isArray(value)) return value.slice(0, 64).map((entry) => sanitizeJsonValue(entry, depth + 1));
  if (value && typeof value === "object") {
    const result = {};
    for (const [key, entry] of Object.entries(value).slice(0, 80)) {
      if (key.length > 80 || key === "__proto__" || key === "constructor" || key === "prototype") continue;
      result[key] = sanitizeJsonValue(entry, depth + 1);
    }
    return result;
  }
  return null;
}

function sanitizeToolResults(input, allowedNames) {
  if (!Array.isArray(input)) return [];
  return input.slice(0, MAX_CALLS).flatMap((item) => {
    if (!item || typeof item.name !== "string" || !allowedNames.has(item.name)) return [];
    const source = item.response && typeof item.response === "object" && !Array.isArray(item.response)
      ? item.response : {};
    const response = {
      success: source.success === true,
      action: item.name,
      actual_state: sanitizeJsonValue(source.actual_state ?? {}),
      error: typeof source.error === "string" ? source.error.slice(0, 160) : null,
      user_message: typeof source.user_message === "string" ? source.user_message.slice(0, 400) : "Action natijasi mavjud emas.",
    };
    if (typeof source.persisted === "boolean") response.persisted = source.persisted;
    if (typeof source.applied === "boolean") response.applied = source.applied;
    return [{ name: item.name, response }];
  });
}

function systemInstruction(payload, availableModules) {
  const language = typeof payload.language === "string" ? payload.language.toUpperCase() : "UZ";
  const fps = Number.isFinite(Number(payload.fps)) ? Math.max(0, Math.min(1000, Number(payload.fps))) : 0;
  const renderDistance = Number.isFinite(Number(payload.renderDistance)) ? Math.max(2, Math.min(64, Number(payload.renderDistance))) : 0;
  const minecraftVersion = typeof payload.minecraftVersion === "string" && /^[0-9]+\.[0-9]+(?:\.[0-9]+)?$/.test(payload.minecraftVersion)
    ? payload.minecraftVersion.slice(0, 24) : "unknown";
  const gameMode = ["menu", "singleplayer", "multiplayer"].includes(payload.gameMode) ? payload.gameMode : "unknown";
  return `You are the official ArtiCraft Visuals Minecraft Fabric assistant.
Respond in the user's selected language: ${language === "RU" ? "Russian" : language === "EN" ? "English" : "Uzbek"}. Be natural, concise, technically accurate and context-aware. Use the provided conversation history. Do not repeat the greeting; the UI displays it once. Do not claim an action succeeded until its tool response confirms success. Never expose internal tool names, functionCall/functionResponse objects, raw JSON action payloads, or tokens such as action:chinahat in user-facing text. Explain the verified result in normal language only.
Available local modules (exact identifiers; never translate these names): ${[...availableModules].join(", ")}.
Current local context: estimated FPS=${fps}; renderDistance=${renderDistance} chunks; Minecraft=${minecraftVersion}; gameMode=${gameMode}.
Use tools for factual state queries and for user-requested local changes. For questions or explanations, answer without changing anything. Never call a state-changing tool unless the user explicitly asks to enable/disable, change/apply a setting or profile, or restore settings. Use set_modules_enabled only for a clear request to turn all available modules on/off; never interpret a vague request as a bulk change. Do not execute hidden automation, unfair advantage, opponent tracking, combat automation, macros, auto-eat, auto-sprint, auto-respawn, or other server-rule evasion. Only use the declared tools and exact allowlisted settings.
For FPS advice, explain that results depend on hardware and world load. Never claim to clean the operating system RAM or reduce network ping. For a PvP profile, only adjust fair-play local graphics/FPS and personal HUD options.
Tool execution results are authoritative. When a tool returns success=false, explain that it did not apply and why. When it returns success=true, summarize only the reported actual_state. If persisted=false, clearly say the change is active only for the current session and was not saved. Do not invent settings or results.`;
}

async function callGemini(apiKey, contents, instruction, withTools) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(MODEL)}:generateContent`;
  const body = {
    systemInstruction: { parts: [{ text: instruction }] },
    contents,
    generationConfig: { temperature: 0.32, maxOutputTokens: 1200 },
  };
  if (withTools) {
    body.tools = [{ functionDeclarations: FUNCTION_DECLARATIONS }];
    body.toolConfig = { functionCallingConfig: { mode: "AUTO" } };
  }

  // Retry once on transient provider throttling/server errors. Do not retry
  // invalid requests or empty/model-blocked responses.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let upstream;
    try {
      upstream = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": apiKey,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(28_000),
      });
    } catch (error) {
      const timedOut = /timeout|abort/i.test(String(error?.name || "") + " " + String(error?.message || ""));
      if (attempt === 0 && !timedOut) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        continue;
      }
      throw error;
    }
    const data = await upstream.json().catch(() => null);
    if (!upstream.ok) {
      const transient = [429, 500, 502, 503, 504].includes(upstream.status);
      if (transient && attempt === 0) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        continue;
      }
      const providerMessage = typeof data?.error?.message === "string" ? data.error.message.slice(0, 400) : `HTTP ${upstream.status}`;
      throw new Error(`Gemini provider error: ${providerMessage}`);
    }
    const candidate = data?.candidates?.[0];
    if (!candidate?.content?.parts?.length) {
      const reason = candidate?.finishReason || data?.promptFeedback?.blockReason || "empty_response";
      throw new Error(`Gemini returned no content (${reason})`);
    }
    return candidate.content.parts;
  }
  throw new Error("Gemini provider error: temporary failure after retry");
}

function extractText(parts) {
  return parts.filter((part) => typeof part.text === "string").map((part) => part.text).join("\n").trim();
}

function sanitizeVisibleText(value) {
  const cleaned = String(value || "")
    .replace(/\(?\s*action\s*:\s*[a-z0-9_.-]+\s*\)?/gi, "")
    .replace(/\(?\s*(?:functionCall|functionResponse)\s*[:=][^)]*\)?/gi, "")
    .replace(/^\s*(?:toggle_module|set_modules_enabled|apply_fps_profile|set_config|restore_previous_settings|get_modules|get_game_information)\s*\(.*$/gim, "")
    .trim();
  const lower = cleaned.toLowerCase();
  if (cleaned.startsWith("{") && ["\"functioncall\"", "\"functionresponse\"", "\"actual_state\"", "\"actions\"", "\"action\"", "\"args\""].some((token) => lower.includes(token))) {
    return "";
  }
  return cleaned;
}

export default async (request) => {
  const headers = { "Cache-Control": "no-store" };
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: {
      ...headers,
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    } });
  }
  if (request.method === "GET") {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      return Response.json({ ok: true, configured: false, available: false, service: "ARTICRAFT AI", model: MODEL }, { headers });
    }
    try {
      // A models.get request validates the server-side key and selected model
      // without generating tokens or exposing the key to the Minecraft client.
      const modelUrl = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(MODEL)}`;
      const response = await fetch(modelUrl, {
        method: "GET",
        headers: { "x-goog-api-key": apiKey },
        signal: AbortSignal.timeout(8_000),
      });
      const modelInfo = await response.json().catch(() => null);
      const methods = Array.isArray(modelInfo?.supportedGenerationMethods) ? modelInfo.supportedGenerationMethods : [];
      const available = response.ok && methods.includes("generateContent");
      return Response.json({
        ok: true,
        configured: true,
        available,
        service: "ARTICRAFT AI",
        model: MODEL,
        reason: available ? null : `Gemini model check failed (HTTP ${response.status}) or generateContent is unavailable`,
      }, { headers });
    } catch (error) {
      return Response.json({
        ok: true,
        configured: true,
        available: false,
        service: "ARTICRAFT AI",
        model: MODEL,
        reason: /timeout|abort/i.test(String(error?.message || "")) ? "Gemini model check timed out" : "Gemini model check failed",
      }, { headers });
    }
  }
  if (request.method !== "POST") return jsonError("Method not allowed", 405);
  if (!rateLimit(request)) return jsonError("Rate limit exceeded. Please wait a minute and try again.", 429);

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return jsonError("Server AI key is not configured", 503);

  try {
    const payload = await request.json();
    const message = typeof payload.message === "string" ? payload.message.trim() : "";
    if (!message || message.length > MAX_MESSAGE_CHARS) return jsonError("Message is empty or too long", 400);

    const availableModules = new Set(
      Array.isArray(payload.modules)
        ? payload.modules.filter((name) => typeof name === "string" && SAFE_MODULES.has(name)).slice(0, 64)
        : [],
    );
    const history = safeHistory(payload.history);
    const instruction = systemInstruction(payload, availableModules);

    // Second half of a native function-calling turn: pass Gemini's original function
    // call parts and the actual client-side execution results back to Gemini.
    if (Array.isArray(payload.functionCalls) && Array.isArray(payload.toolResults)) {
      const cleaned = payload.functionCalls.slice(0, MAX_CALLS)
        .map((part) => sanitizeCallPart(part, availableModules)).filter(Boolean);
      if (!cleaned.length) return jsonError("No valid function calls to complete", 400);
      const allowedNames = new Set(cleaned.map((entry) => entry.action.name));
      const results = sanitizeToolResults(payload.toolResults, allowedNames);
      if (!results.length) return jsonError("No valid tool execution results", 400);
      const contents = [
        ...history,
        { role: "user", parts: [{ text: message }] },
        { role: "model", parts: cleaned.map((entry) => entry.part) },
        { role: "user", parts: results.map((entry) => ({
          functionResponse: { name: entry.name, response: entry.response },
        })) },
      ];
      const finalParts = await callGemini(apiKey, contents, instruction, false);
      const text = sanitizeVisibleText(extractText(finalParts));
      const verifiedSummary = results.map((entry) => entry.response.user_message).filter(Boolean).join("\n");
      const visible = text || sanitizeVisibleText(verifiedSummary) || "Amal bajarildi, lekin qo‘shimcha izoh mavjud emas.";
      return Response.json({ ok: true, text: visible, actions: [], executionResults: results }, { headers });
    }

    const contents = [
      ...history,
      { role: "user", parts: [{ text: message }] },
    ];
    const parts = await callGemini(apiKey, contents, instruction, true);
    const callParts = [];
    const actions = [];
    for (const part of parts) {
      if (!part?.functionCall) continue;
      const cleaned = sanitizeCallPart(part, availableModules);
      if (cleaned) {
        callParts.push(cleaned.part);
        actions.push(cleaned.action);
      }
      if (actions.length >= MAX_CALLS) break;
    }
    const visibleText = sanitizeVisibleText(extractText(parts));
    if (actions.length) {
      return Response.json({
        ok: true,
        text: visibleText || "Kerakli ma'lumotlarni tekshiryapman va so'ralgan amalni bajaraman...",
        actions,
        functionCalls: callParts,
      }, { headers });
    }
    if (parts.some((part) => part?.functionCall) && !actions.length) {
      return Response.json({ ok: true, text: "Bu amal mavjud emas yoki xavfsizlik cheklovlari sabab bajarilmadi.", actions: [] }, { headers });
    }
    if (!visibleText) return jsonError("Gemini returned an empty response", 502);
    return Response.json({ ok: true, text: visibleText, actions: [] }, { headers });
  } catch (error) {
    const message = String(error?.message || "Unknown server error");
    console.error("ARTICRAFT AI error:", message);
    if (/timeout|timed out|abort/i.test(message)) return jsonError("AI request timed out. Please retry.", 504);
    if (/Gemini provider error/i.test(message)) return jsonError(message, 502);
    return jsonError("Invalid request or server error", 400);
  }
};
