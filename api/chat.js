// GigaChat — /api/chat
// Proxy seguro hacia un endpoint de chat compatible con OpenAI.
// La clave de la IA vive SOLO en variables de entorno del servidor (Vercel),
// nunca llega al navegador.
//
// Cadena de proveedores: se intenta en orden y solo se avanza al
// siguiente eslabón cuando el anterior agota su cupo (429). Los cupos
// gratuitos de Groq son POR MODELO, así que el segundo modelo de Groq
// tiene su propio cupo diario, separado del principal, con la misma
// clave. El usuario nunca nota qué eslabón respondió.
//
// Variables de entorno (Vercel → Settings → Environment Variables):
//   AI_API_KEY   (obligatoria) clave del proveedor de IA
//   AI_BASE_URL  (opcional)    por defecto https://api.groq.com/openai/v1
//   AI_MODEL     (opcional)    por defecto openai/gpt-oss-120b
//   AI_MODEL_2   (opcional)    segundo modelo de Groq (misma clave, otro
//                        cupo); por defecto openai/gpt-oss-20b
//   AI_FALLBACK_API_KEY  (opcional) token del proveedor de respaldo
//                        (Cloudflare Workers AI). Sin él no hay tercer
//                        eslabón y la cadena es solo Groq 120b → 20b.
//   AI_FALLBACK_BASE_URL (opcional) dirección del respaldo; en Cloudflare
//                        incluye el ID de cuenta:
//                        https://api.cloudflare.com/client/v4/accounts/<id>/ai/v1
//   AI_FALLBACK_MODEL    (opcional) por defecto @cf/openai/gpt-oss-120b

const DEFAULT_BASE_URL = 'https://api.groq.com/openai/v1';
const DEFAULT_MODEL = 'openai/gpt-oss-120b';
const DEFAULT_MODEL_2 = 'openai/gpt-oss-20b';
const DEFAULT_FALLBACK_MODEL = '@cf/openai/gpt-oss-120b';

// Límites defensivos: la app es gratuita y el nivel gratis del proveedor también.
const MAX_HISTORY_MESSAGES = 40; // mensajes de historial que se reenvían tras el sistema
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
    .slice(-MAX_HISTORY_MESSAGES)
    .map(m => ({ role: m.role, content: m.content.slice(0, MAX_CONTENT_CHARS) }));

  if (messages.length === 0) {
    res.status(400).json({ error: 'No hay mensajes para responder.' });
    return;
  }

  const baseUrl = (process.env.AI_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, '');
  const model = process.env.AI_MODEL || DEFAULT_MODEL;

  let fullMessages = [
    ...(system ? [{ role: 'system', content: system }] : []),
    ...messages
  ];
  // Red de seguridad: si el conjunto recibido es muy largo, se reenvía
  // el primer mensaje (el sistema que arma el cliente) + los últimos 40.
  // Así ningún eslabón gasta su cupo en historiales infinitos.
  if (fullMessages.length > MAX_HISTORY_MESSAGES + 1) {
    fullMessages = [fullMessages[0], ...fullMessages.slice(-MAX_HISTORY_MESSAGES)];
  }
  const temperature = mode === 'routes' ? 0.9 : 0.85;
  const maxTokens = mode === 'routes' ? MAX_TOKENS_ROUTES : MAX_TOKENS_REPLY;

  // Payload para los eslabones de Groq (principal y segundo modelo).
  const groqPayload = (m) => ({
    model: m,
    messages: fullMessages,
    temperature,
    max_tokens: maxTokens,
    // Solo GPT-OSS acepta estos parámetros en Groq (otros modelos
    // rechazan valores fuera de su conjunto con un 400). Razonamiento
    // bajo = respuestas más rápidas y menos tokens gastados pensando;
    // el razonamiento nunca se devuelve al navegador.
    ...(m.includes('gpt-oss')
      ? { reasoning_effort: 'low', include_reasoning: false }
      : {})
  });

  // Eslabón 1: Groq con el modelo principal.
  const primary = {
    baseUrl,
    apiKey,
    payload: groqPayload(model)
  };

  // Eslabón 2: Groq con el segundo modelo. Misma clave y misma
  // dirección; en Groq el cupo diario es por modelo, así que este
  // eslabón sigue vivo cuando el principal agota el suyo.
  const model2 = process.env.AI_MODEL_2 || DEFAULT_MODEL_2;
  const secondary = {
    baseUrl,
    apiKey,
    payload: groqPayload(model2)
  };

  // Eslabón 3: proveedor de respaldo (Cloudflare Workers AI): solo
  // existe si hay token y dirección configurados. Su payload usa
  // parámetros estándar compatibles con OpenAI. Si el modelo es
  // gpt-oss se pide razonamiento bajo, igual que en Groq: en
  // Cloudflare el nivel por defecto es medio y ese razonamiento
  // también cuenta dentro de max_tokens, así que sin esto podría
  // gastar el presupuesto pensando y devolver la respuesta vacía.
  const fallbackKey = process.env.AI_FALLBACK_API_KEY;
  const fallbackBaseUrl = (process.env.AI_FALLBACK_BASE_URL || '').replace(/\/+$/, '');
  const fallbackModel = process.env.AI_FALLBACK_MODEL || DEFAULT_FALLBACK_MODEL;
  const fallback = fallbackKey && fallbackBaseUrl
    ? {
        baseUrl: fallbackBaseUrl,
        apiKey: fallbackKey,
        payload: {
          model: fallbackModel,
          messages: fullMessages,
          temperature,
          max_tokens: maxTokens,
          ...(fallbackModel.includes('gpt-oss')
            ? { reasoning_effort: 'low' }
            : {})
        }
      }
    : null;

  // La cadena, en orden. Sin token de respaldo, la cadena es solo
  // Groq modelo principal → Groq segundo modelo.
  const chain = [primary, secondary, ...(fallback ? [fallback] : [])];

  // Una llamada a un proveedor. Devuelve { text } o { detail, status,
  // retryAfterSec } si el proveedor respondió con error HTTP.
  const attempt = async (provider) => {
    const upstream = await fetch(`${provider.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${provider.apiKey}`
      },
      body: JSON.stringify(provider.payload)
    });
    const data = await upstream.json().catch(() => null);
    if (!upstream.ok) {
      const retryAfter = parseFloat(upstream.headers?.get?.('retry-after'));
      return {
        // Groq usa error.message; Cloudflare usa errors[0].message.
        detail: data?.error?.message || data?.errors?.[0]?.message
          || `El proveedor de IA respondió ${upstream.status}.`,
        status: upstream.status,
        retryAfterSec: Number.isFinite(retryAfter) ? retryAfter : null
      };
    }
    return { text: data?.choices?.[0]?.message?.content?.trim() || '' };
  };

  // ¿El error es de cupo diario (no se arregla esperando unos minutos)?
  const isDailyLimit = (r) => /per day|daily|\bTPD\b|\bRPD\b|neurons/i.test(r?.detail || '');

  // Traduce un error del proveedor a un mensaje claro en español.
  // El detalle crudo (en inglés, con ids internos de la cuenta) queda
  // solo en los registros del servidor, nunca llega al usuario.
  const sendProviderError = (r) => {
    console.error('Proveedor de IA:', r.status, r.detail);
    if (r.status === 429) {
      // Límite del nivel gratuito: con mucha gente a la vez es el
      // error esperado. Distinguimos el cupo del día (vuelve mañana)
      // del límite por minuto (vuelve en unos minutos).
      const daily = isDailyLimit(r);
      res.status(429).json({
        error: daily
          ? '⏳ Hay mucha gente usando GigaChat y la IA llegó a su límite gratuito de hoy. Tu chat queda guardado: vuelve a intentarlo más tarde.'
          : '⏳ Hay mucha gente usando GigaChat en este momento y la IA llegó a su límite temporal. Espera unos minutos e inténtalo de nuevo: tu chat queda guardado.'
      });
      return;
    }
    res.status(502).json({ error: 'La IA no pudo responder esta vez. Inténtalo de nuevo en un momento.' });
  };

  // ¿El texto sirve? En modo rutas además debe producir al menos una ruta.
  const usable = (t) => !!t && (mode !== 'routes' || parseRoutes(t).length > 0);

  // Flujo completo contra un proveedor: la llamada, un reintento corto
  // si hay límite por minuto y un reintento si la respuesta vino vacía
  // o inservible. Devuelve { text } o { errorResult }.
  const runFlow = async (provider) => {
    let r = await attempt(provider);
    // Límite por minuto con espera corta: un solo reintento tras la
    // espera que pide el proveedor (máx. 4 s) suele salvar la respuesta
    // sin que el usuario vea ningún error.
    if (r.detail && r.status === 429 && r.retryAfterSec !== null && r.retryAfterSec <= 4) {
      await new Promise(resolve => setTimeout(resolve, r.retryAfterSec * 1000 + 250));
      r = await attempt(provider);
    }
    if (r.detail) return { errorResult: r };
    let text = r.text;

    if (!usable(text)) {
      // Los modelos de razonamiento a veces gastan todo el presupuesto de
      // tokens pensando y devuelven el contenido vacío: un reintento suele
      // bastar. Nunca se devuelve un 200 vacío al cliente.
      const r2 = await attempt(provider);
      if (r2.detail) return { errorResult: r2 };
      if (r2.text) text = r2.text;
    }
    return { text: text || '' };
  };

  try {
    // Se recorre la cadena en orden. Solo se avanza al siguiente
    // eslabón cuando el anterior termina en error de cupo (429: el
    // cupo diario agotado, o un límite por minuto que ni con el
    // reintento se resolvió). Cualquier otro error (p. ej. un 500)
    // detiene la cadena y mantiene el comportamiento de siempre,
    // sin llamadas duplicadas.
    const quotaErrors = [];
    let outcome = null;
    for (let i = 0; i < chain.length; i++) {
      outcome = await runFlow(chain[i]);
      if (!outcome.errorResult) break;
      if (outcome.errorResult.status !== 429) break;
      quotaErrors.push(outcome.errorResult);
      if (i < chain.length - 1) {
        console.error('Eslabón en límite (429); probando el siguiente de la cadena.');
      }
    }

    if (outcome.errorResult) {
      if (outcome.errorResult.status === 429) {
        // Todos los eslabones disponibles agotaron su cupo: recién
        // ahora sale el mensaje amable. Si cualquiera marcó cupo
        // diario, el mensaje es el de "límite de hoy" y no el de
        // "unos minutos".
        const daily = quotaErrors.find(isDailyLimit);
        sendProviderError(daily
          ? { status: 429, detail: daily.detail }
          : outcome.errorResult);
      } else {
        sendProviderError(outcome.errorResult);
      }
      return;
    }
    const text = outcome.text;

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
