// GigaChat — /api/chat
// Proxy seguro hacia un endpoint de chat compatible con OpenAI.
// La clave de la IA vive SOLO en variables de entorno del servidor (Vercel),
// nunca llega al navegador.
//
// Variables de entorno (Vercel → Settings → Environment Variables):
//   AI_API_KEY   (obligatoria) clave del proveedor de IA
//   AI_BASE_URL  (opcional)    por defecto https://api.groq.com/openai/v1
//   AI_MODEL     (opcional)    por defecto openai/gpt-oss-120b

const DEFAULT_BASE_URL = 'https://api.groq.com/openai/v1';
const DEFAULT_MODEL = 'openai/gpt-oss-120b';

// Límites defensivos: la app es gratuita y el nivel gratis del proveedor también.
const MAX_MESSAGES = 14;        // mensajes de historial que se reenvían como máximo
const MAX_CONTENT_CHARS = 4000; // por mensaje
const MAX_SYSTEM_CHARS = 6000;
// GPT-OSS razona antes de responder y ese razonamiento cuenta dentro del
// límite de tokens: con un límite bajo puede gastarlo todo pensando y
// devolver el contenido vacío. El límite es un techo, no una meta: la
// longitud visible la sigue fijando el prompt del sistema.
const MAX_TOKENS_REPLY = 800;
const MAX_TOKENS_ROUTES = 900;

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Método no permitido. Usa POST.' });
    return;
  }

  const apiKey = process.env.AI_API_KEY;
  if (!apiKey) {
    res.status(500).json({
      error: 'Falta la clave de la IA en el servidor. Configura AI_API_KEY en Vercel (Settings → Environment Variables) y vuelve a desplegar.'
    });
    return;
  }

  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch { body = null; }
  }
  if (!body || typeof body !== 'object') {
    res.status(400).json({ error: 'Cuerpo de la petición no válido.' });
    return;
  }

  const system = typeof body.system === 'string' ? body.system.slice(0, MAX_SYSTEM_CHARS) : '';
  const rawMessages = Array.isArray(body.messages) ? body.messages : [];
  const mode = body.mode === 'routes' ? 'routes' : 'reply';

  const messages = rawMessages
    .filter(m => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
    .slice(-MAX_MESSAGES)
    .map(m => ({ role: m.role, content: m.content.slice(0, MAX_CONTENT_CHARS) }));

  if (messages.length === 0) {
    res.status(400).json({ error: 'No hay mensajes para responder.' });
    return;
  }

  const baseUrl = (process.env.AI_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, '');
  const model = process.env.AI_MODEL || DEFAULT_MODEL;

  const payload = {
    model,
    messages: [
      ...(system ? [{ role: 'system', content: system }] : []),
      ...messages
    ],
    temperature: mode === 'routes' ? 0.9 : 0.85,
    max_tokens: mode === 'routes' ? MAX_TOKENS_ROUTES : MAX_TOKENS_REPLY,
    // Solo GPT-OSS acepta estos parámetros en Groq (otros modelos
    // rechazan valores fuera de su conjunto con un 400). Razonamiento
    // bajo = respuestas más rápidas y menos tokens gastados pensando;
    // el razonamiento nunca se devuelve al navegador.
    ...(model.includes('gpt-oss')
      ? { reasoning_effort: 'low', include_reasoning: false }
      : {})
  };

  // Una llamada al proveedor. Devuelve { text } o { detail } si el
  // proveedor respondió con error HTTP.
  const attempt = async () => {
    const upstream = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`
      },
      body: JSON.stringify(payload)
    });
    const data = await upstream.json().catch(() => null);
    if (!upstream.ok) {
      return { detail: data?.error?.message || `El proveedor de IA respondió ${upstream.status}.` };
    }
    return { text: data?.choices?.[0]?.message?.content?.trim() || '' };
  };

  // ¿El texto sirve? En modo rutas además debe producir al menos una ruta.
  const usable = (t) => !!t && (mode !== 'routes' || parseRoutes(t).length > 0);

  try {
    let r = await attempt();
    if (r.detail) {
      res.status(502).json({ error: `Error de la IA: ${r.detail}` });
      return;
    }
    let text = r.text;

    if (!usable(text)) {
      // Los modelos de razonamiento a veces gastan todo el presupuesto de
      // tokens pensando y devuelven el contenido vacío: un reintento suele
      // bastar. Nunca se devuelve un 200 vacío al cliente.
      const r2 = await attempt();
      if (!r2.detail && r2.text) text = r2.text;
    }

    if (!text) {
      res.status(502).json({ error: 'La IA devolvió una respuesta vacía. Inténtalo de nuevo.' });
      return;
    }

    if (mode === 'routes') {
      const routes = parseRoutes(text);
      if (!routes.length) {
        res.status(502).json({ error: 'La IA no pudo generar rutas esta vez. Inténtalo de nuevo.' });
        return;
      }
      res.status(200).json({ routes, raw: text });
    } else {
      res.status(200).json({ text });
    }
  } catch (err) {
    res.status(502).json({ error: 'No se pudo contactar con el proveedor de IA. Revisa tu conexión e inténtalo de nuevo.' });
  }
}

// Las rutas llegan como líneas; se aceptan listas numeradas, con guiones o JSON.
function parseRoutes(text) {
  try {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed)) {
      return parsed.filter(r => typeof r === 'string' && r.trim()).map(r => r.trim()).slice(0, 3);
    }
  } catch { /* no era JSON, seguimos con líneas */ }

  return text
    .split('\n')
    .map(l => l.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, '').trim())
    .filter(l => l.length >= 8)
    .slice(0, 3);
}
