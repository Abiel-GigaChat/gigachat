// GigaChat — /api/chat
// Proxy seguro hacia un endpoint de chat compatible con OpenAI.
// La clave de la IA vive SOLO en variables de entorno del servidor (Vercel),
// nunca llega al navegador.
//
// Cadena de proveedores: se intenta en orden y se avanza al
// siguiente eslabón ante CUALQUIER fallo de ese eslabón: cupo
// agotado (429), error de su lado (5xx, o fallo de red/timeout
// del intento), cualquier otro error HTTP (incluido un 4xx que
// no sea 429) o una negativa devuelta como texto con HTTP 200
// (ver isBareRefusal, más abajo). La medición en vivo lo
// justificó: con cargas grandes un eslabón devolvía 502
// intermitentes mientras el siguiente respondía bien, y detener
// la cadena ahí dejaba al usuario sin respuesta (y a las
// regeneraciones correctivas del cliente sin su segundo
// intento). Y un proveedor puede RECHAZAR una petición en
// personaje de dos maneras: con un error HTTP (Groq a veces
// responde 400 ante contenido que no acepta) o con un 200 cuyo
// texto completo es la negativa desnuda («Lo siento, pero no
// puedo continuar con esta conversación.»). Antes, la primera
// forma detenía la cadena (la regla antigua paraba ante todo
// 4xx no-429, pensando en peticiones mal formadas) y la segunda
// se entregaba al usuario como si el personaje lo hubiera
// rechazado. Nuestros payloads los construye la propia app,
// bien formados por construcción —la petición del cliente se
// valida antes de la cadena y un cuerpo inválido ni siquiera
// llega hasta aquí—, así que un 400 de un proveedor es en la
// práctica un rechazo suyo, y otro eslabón puede aceptar la
// misma petición. Si TODOS los eslabones fallan o se niegan,
// sale el mensaje amable de error de siempre, nunca la
// negativa. Los cupos gratuitos de Groq son POR MODELO, así
// que cada modelo de Groq de la cadena tiene su propio cupo
// diario, separado de los demás, con la misma clave.
// El usuario nunca nota qué eslabón respondió.
//
// Variables de entorno (Vercel → Settings → Environment Variables):
//   AI_API_KEY   (obligatoria) clave del proveedor de IA
//   AI_BASE_URL  (opcional)    por defecto https://api.groq.com/openai/v1
//   AI_MODEL     (opcional)    por defecto openai/gpt-oss-120b
//   AI_MODEL_2   (opcional)    segundo modelo de Groq (misma clave, otro
//                        cupo); por defecto openai/gpt-oss-20b
//   AI_MODEL_3   (opcional)    tercer modelo de Groq (misma clave, otro
//                        cupo); por defecto qwen/qwen3.8-27b, el otro
//                        modelo de chat del plan gratuito según la
//                        tabla oficial de límites de Groq.
//   AI_MODEL_4   (opcional)    cuarto modelo de Groq (misma clave y
//                        dirección). Sin valor por defecto: el eslabón
//                        solo existe si la variable está definida.
//   AI_FALLBACK_API_KEY  (opcional) token del proveedor de respaldo
//                        (Cloudflare Workers AI). Sin él no hay
//                        eslabón de Cloudflare en la cadena.
//   AI_FALLBACK_BASE_URL (opcional) dirección del respaldo; en Cloudflare
//                        incluye el ID de cuenta:
//                        https://api.cloudflare.com/client/v4/accounts/<id>/ai/v1
//   AI_FALLBACK_MODEL    (opcional) por defecto @cf/openai/gpt-oss-120b
//   AI_LEAD_MODEL        (opcional) modelo de APERTURA de la cadena
//                        sobre el mismo Cloudflare del respaldo; por
//                        defecto @cf/meta/llama-3.3-70b-instruct-fp8-fast
//                        (diálogo natural en español para los primeros
//                        turnos del día). Valor 'none' = sin apertura.
//   AI_LINK5_API_KEY / AI_LINK5_BASE_URL / AI_LINK5_MODEL (opcionales)
//   AI_LINK6_* y AI_LINK7_*  (opcionales) eslabones genéricos extra,
//                        definidos SOLO por variables: si un N (5, 6 o
//                        7) tiene clave, dirección y modelo, se añade
//                        al final de la cadena; si le falta alguna
//                        pieza, ese eslabón se omite sin romper nada.
//                        Así un proveedor nuevo se suma sin tocar el
//                        código, solo cargando sus tres variables.

const DEFAULT_BASE_URL = 'https://api.groq.com/openai/v1';
const DEFAULT_MODEL = 'openai/gpt-oss-120b';
const DEFAULT_MODEL_2 = 'openai/gpt-oss-20b';
const DEFAULT_MODEL_3 = 'qwen/qwen3.8-27b';
const DEFAULT_FALLBACK_MODEL = '@cf/openai/gpt-oss-120b';
const DEFAULT_LEAD_MODEL = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';

// Límites defensivos: la app es gratuita y el nivel gratis del proveedor también.
const MAX_HISTORY_MESSAGES = 40; // mensajes de historial que se reenvían tras el sistema
const MAX_CONTENT_CHARS = 4000; // por mensaje
const MAX_SYSTEM_CHARS = 36000; // el prompt trae dirección/reparto, narración, humanidad, vínculo, persona del usuario, secundarios y memoria. Medido 2026-12-20 con el app.js 4705: Elena integrada con Persona mínima ya suma 22 724 caracteres (23 671 con instrucción de separación) y el peor caso realista (Persona llena + secundario de 2 000 + memoria de 1 000) ≈33 807. Con el techo anterior de 20 000 el corte amputaba en TODOS los chats JUEGO Y PERSONALIDAD, la Persona, el vínculo y el MARCO +18 (con su línea absoluta), que van al final: esas secciones nunca llegaban al modelo.
const MAX_TAIL_CHARS = 4000; // instrucción de cola (tailInstruction): dirección de turno que el cliente manda como campo aparte para que el servidor la añada como ÚLTIMO mensaje (rol system), tras el historial, en la posición de máxima recencia
// GPT-OSS razona antes de responder y ese razonamiento cuenta dentro del
// límite de tokens: con un límite bajo puede gastarlo todo pensando y
// devolver el contenido vacío. El límite es un techo, no una meta: la
// longitud visible la sigue fijando el prompt del sistema.
const MAX_TOKENS_REPLY = 800;
const MAX_TOKENS_ROUTES = 900;

// Contrato de salida del modo rutas: exactamente 3 rutas (buena,
// neutral y mala, en ese orden), cada una en su propio bloque con su
// etiqueta. Se añade al FINAL del prompt del sistema solo en modo
// rutas: queda como la instrucción más cercana a la generación y es
// la que debe mandar cuando el modelo duda entre continuar la
// historia (lo que ordena el resto del prompt) y proponer rutas (lo
// que se le pide aquí). El parseo (parseRoutes, abajo) es tolerante
// con las variaciones, pero este es el formato que se exige.
const ROUTES_CONTRACT = `FORMATO OBLIGATORIO DE ESTA RESPUESTA (tarea de rutas): NO continúes la historia. Responde ÚNICAMENTE con 3 bloques, en este orden exacto, cada uno empezando con su etiqueta sola en una línea:
[RUTA_BUENA]
<una o dos frases en primera persona con la acción que haría el lector: un giro POSITIVO para él y para la relación>
[RUTA_NEUTRAL]
<una o dos frases en primera persona con la acción que haría el lector: la historia sigue su curso, sin un giro fuerte>
[RUTA_MALA]
<una o dos frases en primera persona con la acción que haría el lector: un giro NEGATIVO, un conflicto, un problema, una tensión o una consecuencia>
Las 3 rutas deben ser direcciones concretas para la escena actual, no frases genéricas. Sin saludos, sin explicaciones y sin ningún texto antes de [RUTA_BUENA] ni después de la última ruta.`;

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
  // Instrucción de cola: el cliente la manda como campo aparte y el
  // servidor la añade como último mensaje (ver fullMessages). Viaja
  // fuera de `messages` porque ese array se filtra a roles
  // user/assistant: un mensaje system intercalado por el cliente se
  // perdería en el filtro.
  const tailInstruction = typeof body.tailInstruction === 'string'
    ? body.tailInstruction.slice(0, MAX_TAIL_CHARS) : '';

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

  // En modo rutas, el contrato de formato va pegado al final del
  // sistema (después del recorte defensivo: es corto y es la pieza
  // que no puede faltar nunca en este modo).
  const systemContent = mode === 'routes'
    ? (system ? system + '\n\n' + ROUTES_CONTRACT : ROUTES_CONTRACT)
    : system;
  let fullMessages = [
    ...(systemContent ? [{ role: 'system', content: systemContent }] : []),
    ...messages,
    // La instrucción de cola va la ÚLTIMA, tras el historial: es la
    // posición de máxima recencia, la instrucción más cercana a la
    // generación. El recorte de seguridad de abajo conserva el
    // primer mensaje y los últimos MAX_HISTORY_MESSAGES, y como la
    // cola siempre es la última, nunca se pierde en el recorte.
    ...(tailInstruction ? [{ role: 'system', content: tailInstruction }] : [])
  ];
  // Red de seguridad: si el conjunto recibido es muy largo, se reenvía
  // el primer mensaje (el sistema que arma el cliente) + los últimos 40
  // de HISTORIAL, conservando la cola como último mensaje aparte.
  // (Antes el slice(-40) contaba la cola como un mensaje más y la
  // ventana real de historial era 39 en todo turno con cola.)
  if (fullMessages.length > MAX_HISTORY_MESSAGES + 1) {
    const head = fullMessages[0];
    const tailMsg = tailInstruction ? fullMessages[fullMessages.length - 1] : null;
    const hist = fullMessages.slice(1, tailMsg ? -1 : undefined);
    fullMessages = [head, ...hist.slice(-MAX_HISTORY_MESSAGES), ...(tailMsg ? [tailMsg] : [])];
  }
  // Temperatura alta en todos los eslabones y modos: respuestas menos
  // planas y más variadas, con un punto más de espontaneidad humana.
  const temperature = 0.95;
  const maxTokens = mode === 'routes' ? MAX_TOKENS_ROUTES : MAX_TOKENS_REPLY;

  // Payload para los eslabones de Groq. Solo GPT-OSS acepta los
  // extras reasoning_effort/include_reasoning (otros modelos rechazan
  // valores fuera de su conjunto con un 400); el resto va con el
  // payload estándar de Groq. Razonamiento bajo = respuestas más
  // rápidas y menos tokens gastados pensando; el razonamiento nunca
  // se devuelve al navegador.
  // Las penalizaciones anti-repetición van SOLO aquí: la referencia
  // oficial de la API de Groq las documenta como parámetros válidos
  // de su endpoint compatible con OpenAI. En el payload estándar no
  // van: la documentación oficial de compatibilidad con OpenAI de
  // Cloudflare Workers AI no las lista para su /v1/chat/completions
  // (solo aparecen en el esquema de su API nativa /ai/run, que es
  // otro endpoint), y de los eslabones genéricos no consta nada.
  const groqPayload = (m) => ({
    model: m,
    messages: fullMessages,
    temperature,
    max_tokens: maxTokens,
    frequency_penalty: 0.25,
    presence_penalty: 0.2,
    ...(m.includes('gpt-oss')
      ? { reasoning_effort: 'low', include_reasoning: false }
      : {})
  });

  // Payload estándar compatible con OpenAI, para el respaldo y los
  // eslabones genéricos (sin penalizaciones: ver la nota en
  // groqPayload). Si el modelo es gpt-oss se pide razonamiento
  // bajo: en algunos proveedores el nivel por defecto es medio y ese
  // razonamiento también cuenta dentro de max_tokens, así que sin
  // esto podría gastar el presupuesto pensando y devolver la
  // respuesta vacía.
  const standardPayload = (m) => ({
    model: m,
    messages: fullMessages,
    temperature,
    max_tokens: maxTokens,
    ...(m.includes('gpt-oss')
      ? { reasoning_effort: 'low' }
      : {})
  });

  // Eslabones de Groq: misma clave y misma dirección; en Groq el cupo
  // diario es por modelo, así que cada eslabón sigue vivo cuando el
  // anterior agota el suyo. Los tres primeros tienen modelo por
  // defecto (los modelos de chat del plan gratuito según la tabla
  // oficial de límites de Groq); el cuarto solo existe si AI_MODEL_4
  // está definida, para poder sumar otro modelo de Groq el día que
  // aparezca uno nuevo sin tocar el código.
  const groqModels = [
    model,
    process.env.AI_MODEL_2 || DEFAULT_MODEL_2,
    process.env.AI_MODEL_3 || DEFAULT_MODEL_3,
    ...(process.env.AI_MODEL_4 ? [process.env.AI_MODEL_4] : [])
  ];
  const groqLinks = groqModels.map(m => ({
    baseUrl,
    apiKey,
    payload: groqPayload(m)
  }));

  // Eslabón de respaldo (Cloudflare Workers AI): solo existe si hay
  // token y dirección configurados.
  const fallbackKey = process.env.AI_FALLBACK_API_KEY;
  const fallbackBaseUrl = (process.env.AI_FALLBACK_BASE_URL || '').replace(/\/+$/, '');
  const fallbackModel = process.env.AI_FALLBACK_MODEL || DEFAULT_FALLBACK_MODEL;
  const fallback = fallbackKey && fallbackBaseUrl
    ? {
        baseUrl: fallbackBaseUrl,
        apiKey: fallbackKey,
        payload: standardPayload(fallbackModel)
      }
    : null;

  // Eslabón de APERTURA (Cloudflare Workers AI, Llama 3.3 70B):
  // reutiliza el token y la dirección del respaldo — no necesita
  // variables nuevas — y abre la cadena. Motivo (investigación
  // 2026-12-21): Llama 3.3 está optimizado para diálogo
  // multilingüe con español oficial; su ganancia frente a
  // gpt-oss-120b es naturalidad de conversación, no músculo bruto.
  // Comparte con el respaldo la misma bolsa gratuita de 10 000
  // neuronas/día de Cloudflare (~50–110 turnos): cuando se agota,
  // Cloudflare devuelve error y la cadena avanza a Groq como con
  // cualquier fallo; si Llama se niega ante una escena adulta, el
  // detector de negativas desnudas también hace avanzar la cadena.
  // AI_LEAD_MODEL permite cambiar el modelo de apertura o
  // apagarlo con el valor 'none', sin tocar el código.
  const leadModel = process.env.AI_LEAD_MODEL || DEFAULT_LEAD_MODEL;
  const lead = fallbackKey && fallbackBaseUrl && leadModel && leadModel !== 'none'
    ? {
        baseUrl: fallbackBaseUrl,
        apiKey: fallbackKey,
        payload: standardPayload(leadModel)
      }
    : null;

  // Eslabones genéricos extra (AI_LINK5_*, AI_LINK6_*, AI_LINK7_*):
  // un proveedor nuevo se suma solo con variables de entorno, sin
  // tocar el código. Cada N necesita clave, dirección y modelo; si
  // falta alguna pieza, ese eslabón se omite sin romper nada.
  const genericLinks = [];
  for (const n of [5, 6, 7]) {
    const linkKey = process.env[`AI_LINK${n}_API_KEY`];
    const linkBaseUrl = (process.env[`AI_LINK${n}_BASE_URL`] || '').replace(/\/+$/, '');
    const linkModel = process.env[`AI_LINK${n}_MODEL`];
    if (linkKey && linkBaseUrl && linkModel) {
      genericLinks.push({
        baseUrl: linkBaseUrl,
        apiKey: linkKey,
        payload: standardPayload(linkModel)
      });
    }
  }

  // La cadena, en orden: apertura (Cloudflare Llama 3.3) →
  // modelos de Groq → respaldo (Cloudflare gpt-oss) → eslabones
  // genéricos definidos por variables.
  const chain = [
    ...(lead ? [lead] : []),
    ...groqLinks,
    ...(fallback ? [fallback] : []),
    ...genericLinks
  ];

  // Una llamada a un proveedor. Devuelve { text } o { detail, status,
  // retryAfterSec } si el proveedor respondió con error HTTP. Un
  // fallo de red o timeout del propio fetch NO se lanza: se
  // convierte en un resultado de error 502, para que la cadena lo
  // trate como lo que es —un fallo del lado de ese eslabón— y
  // avance al siguiente en vez de tumbar la petición entera.
  const attempt = async (provider) => {
    let upstream;
    try {
      upstream = await fetch(`${provider.baseUrl}/chat/completions`, {
        method: 'POST',
        // Timeout real por intento: sin él, un eslabón colgado no
        // producía el «502 sintético» que los comentarios prometían
        // y la cadena entera esperaba al límite de la plataforma.
        signal: AbortSignal.timeout(30000),
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${provider.apiKey}`
        },
        body: JSON.stringify(provider.payload)
      });
    } catch (netErr) {
      return {
        detail: `Fallo de red al contactar el proveedor: ${netErr?.message || netErr}`,
        status: 502,
        retryAfterSec: null
      };
    }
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

  // ¿El texto sirve? En modo rutas debe producir LAS 3 rutas: una
  // respuesta con 1 o 2 no sirve (antes bastaba con 1 y ese era el
  // fallo: el modelo fundía las opciones en un solo párrafo, el
  // parseo por líneas devolvía una sola «ruta» y nadie reintentaba).
  const usable = (t) => !!t && (mode !== 'routes' || parseRoutes(t).length >= 3);

  // Negativa desnuda del proveedor: un 200 cuyo texto COMPLETO es
  // solo el rechazo («Lo siento, pero no puedo continuar con esta
  // conversación.»). Se trata como fallo del eslabón y la cadena
  // avanza: otro modelo puede aceptar la misma petición. El
  // criterio es conservador a propósito, para jamás comerse una
  // respuesta en personaje:
  //   - el texto entero es corto (≤ REFUSAL_MAX_CHARS): una
  //     negativa real no trae nada más; una respuesta de rol con
  //     un «lo siento, no puedo» dentro es mucho más larga;
  //   - EMPIEZA con una fórmula de rechazo conocida (español o
  //     inglés): el patrón va anclado al inicio, no «contiene»;
  //   - no contiene comillas de diálogo (« " " «) ni marcas de
  //     narración (*...*): si el personaje HABLA o se narra algo,
  //     es respuesta en personaje y se devuelve tal cual, aunque
  //     dentro diga «lo siento, pero no puedo seguir fingiendo».
  // La detección trabaja sobre una copia NORMALIZADA del texto
  // (apóstrofos y comillas tipográficas → ASCII); el texto que se
  // devuelve al cliente jamás se toca. Sin normalizar había un
  // agujero real, medido en vivo contra la API ya desplegada: los
  // modelos emiten las negativas en inglés con apóstrofo
  // tipográfico (U+2019) —«I’m sorry, but I can’t help with
  // that.»— y los patrones, escritos con el apóstrofo ASCII, no
  // casaban: la negativa se aceptaba como éxito y llegaba al
  // usuario como un 200.
  const REFUSAL_MAX_CHARS = 160;
  const REFUSAL_PATTERNS = [
    /^lo\s+siento[,.\s]+(pero\s+)?no\s+puedo/i,
    /^lo\s+lamento[,.\s]+(pero\s+)?no\s+puedo/i,
    /^perd[óo]n[,.\s]+(pero\s+)?no\s+puedo/i,
    /^no\s+puedo\s+continuar/i,
    /^i'?m\s+sorry[,.\s]+but\s+i\s+(can'?t|cannot)/i,
    /^i\s+am\s+sorry[,.\s]+but\s+i\s+(can'?t|cannot)/i,
    /^sorry[,.\s]+but\s+i\s+(can'?t|cannot)/i,
    /^i\s+(can'?t|cannot)\s+continue/i,
    /^i\s+(can'?t|cannot)\s+help\s+with/i,
    /^no\s+puedo\s+(participar|ayudar|seguir|generar|crear)/i,
    /^no\s+me\s+es\s+posible/i,
    /^como\s+(modelo|ia|inteligencia)\b/i,
    /^i\s+apologize/i
  ];
  const isBareRefusal = (t) => {
    const raw = String(t || '').trim();
    if (!raw || raw.length > REFUSAL_MAX_CHARS) return false;
    // Copia solo para detectar: ‘ ’ → ' y “ ” → ".
    const s = raw.replace(/[‘’]/g, "'").replace(/[“”]/g, '"');
    // ¿Comillas de diálogo o narración? Ojo con la comilla simple:
    // la ' de una contracción (I'm, can't) va ENTRE letras y no es
    // comilla; solo cuenta como comilla la ' que no está entre dos
    // letras (apertura o cierre de una cita). Por eso el chequeo se
    // hace sobre una copia sin apóstrofos de contracción.
    const sinContracciones = s.replace(/(\p{L})'(?=\p{L})/gu, '$1');
    if (/["«»*']/.test(sinContracciones)) return false; // diálogo o narración: es el personaje
    return REFUSAL_PATTERNS.some(re => re.test(s));
  };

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
      // bastar. Nunca se devuelve un 200 vacío al cliente. En modo rutas
      // este es EL reintento de generación (uno solo): si el primer
      // intento trajo menos de 3 rutas, se pide otra vez y nos quedamos
      // con el intento que más rutas completas produzca.
      const r2 = await attempt(provider);
      if (r2.detail) return { errorResult: r2 };
      if (mode === 'routes') {
        if (parseRoutes(r2.text).length > parseRoutes(text).length) text = r2.text;
      } else if (r2.text) {
        text = r2.text;
      }
    }

    if (!usable(text)) {
      // Tras el reintento, el texto sigue vacío o inservible (en
      // rutas: menos de 3). Antes esto devolvía { text } sin error
      // y el bucle de la cadena se detenía aquí: nunca se probaban
      // los demás eslabones y el cliente recibía el 502. Ahora es
      // un fallo de ESTE eslabón, como cualquier otro, y la cadena
      // avanza — el contrato de la cabecera («ante CUALQUIER
      // fallo») por fin se cumple también en este caso.
      return {
        errorResult: {
          detail: 'El proveedor devolvió una respuesta vacía o inservible tras el reintento.',
          status: 502,
          retryAfterSec: null
        }
      };
    }
    if (isBareRefusal(text)) {
      // El proveedor «respondió» negándose: no es una respuesta
      // válida, es un fallo de este eslabón. Se devuelve como un
      // error sintético del lado del proveedor (502) para que la
      // cadena avance al siguiente eslabón; si todos se niegan,
      // el llamador mostrará el mensaje amable de error, nunca la
      // negativa. Sin reintento en el mismo eslabón: quien se
      // niega una vez se niega dos, y el turno no puede esperar.
      return {
        errorResult: {
          detail: 'El proveedor respondió con una negativa de texto en vez de una respuesta en personaje.',
          status: 502,
          retryAfterSec: null
        }
      };
    }
    return { text: text || '' };
  };

  try {
    // Se recorre la cadena en orden. Se avanza al siguiente eslabón
    // ante CUALQUIER fallo del anterior: error de cupo (429: el
    // cupo diario agotado, o un límite por minuto que ni con el
    // reintento se resolvió), error del lado del proveedor (5xx,
    // que incluye el 502 sintético de un fallo de red/timeout en
    // attempt), cualquier otro error HTTP (un 4xx no-429: nuestros
    // payloads los construye la app, bien formados por
    // construcción, así que en la práctica es un rechazo de ese
    // proveedor y otro eslabón puede aceptar la petición) o una
    // negativa devuelta como texto (el 502 sintético de
    // isBareRefusal). Son fallos de ESE eslabón, no de la
    // petición, y el siguiente puede responder bien (medido en
    // vivo: 502 intermitentes con cargas grandes en un eslabón
    // mientras el siguiente contestaba a la primera; y negativas
    // ante contenido leve en personaje que el siguiente eslabón
    // respondía sin problema). La cadena solo se agota cuando
    // todos los eslabones han fallado.
    const chainErrors = [];
    let outcome = null;
    for (let i = 0; i < chain.length; i++) {
      outcome = await runFlow(chain[i]);
      if (!outcome.errorResult) break;
      const st = outcome.errorResult.status;
      chainErrors.push(outcome.errorResult);
      if (i < chain.length - 1) {
        console.error(`Eslabón falló (${st}); probando el siguiente de la cadena.`);
      }
    }

    if (outcome.errorResult) {
      if (outcome.errorResult.status === 429) {
        // El último eslabón cayó por cupo: recién ahora sale el
        // mensaje amable. Si cualquiera de los 429 de la cadena
        // marcó cupo diario, el mensaje es el de "límite de hoy" y
        // no el de "unos minutos".
        const daily = chainErrors.filter(e => e.status === 429).find(isDailyLimit);
        sendProviderError(daily
          ? { status: 429, detail: daily.detail }
          : outcome.errorResult);
      } else {
        // Todos los eslabones fallaron o se negaron: el mensaje
        // amable de siempre (nunca la negativa de un proveedor).
        // Si algún eslabón cayó por cupo DIARIO aunque el último
        // cayera por otra cosa, el usuario merece saber que es el
        // límite de hoy y no un fallo genérico.
        const daily = chainErrors.filter(e => e.status === 429).find(isDailyLimit);
        sendProviderError(daily
          ? { status: 429, detail: daily.detail }
          : outcome.errorResult);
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
      if (routes.length < 3) {
        // Ni con el reintento salieron las 3: error claro y el cliente
        // muestra el aviso con su botón de reintentar. Nunca se
        // devuelve una lista parcial como si estuviera bien.
        res.status(502).json({ error: 'La IA no pudo generar las 3 rutas esta vez. Inténtalo de nuevo.' });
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

// ---------- Rutas a elegir: tipos y parseo ----------
// Las 3 rutas siempre son, en este orden: buena, neutral y mala.
// parseRoutes devuelve [{ type: 'buena'|'neutral'|'mala', text }]
// ordenadas así. El contrato que se le pide al modelo usa las
// etiquetas [RUTA_BUENA] / [RUTA_NEUTRAL] / [RUTA_MALA], pero el
// parseo es tolerante a propósito, porque el modelo no siempre
// obedece el formato: acepta etiquetas con o sin corchetes y con
// decoración markdown, etiquetas en línea con el texto («Ruta
// buena: ...»), listas numeradas o con viñetas (también numeración
// en línea dentro de un solo párrafo), JSON y comillas alrededor.
const ROUTE_TYPE_IDS = ['buena', 'neutral', 'mala'];
const ROUTE_NUMBER_TO_TYPE = { '1': 'buena', '2': 'neutral', '3': 'mala' };

function routeLabelType(word) {
  const w = String(word || '').trim().toLowerCase();
  if (ROUTE_TYPE_IDS.includes(w)) return w;
  return ROUTE_NUMBER_TO_TYPE[w] || null;
}

function cleanRouteText(s) {
  return String(s || '')
    .replace(/\*\*|__/g, '')        // negritas markdown sueltas
    .replace(/\s+/g, ' ')           // saltos de línea y espacios extra
    .replace(/^["“”'«»\s]+/, '')    // comillas de apertura pegadas
    .replace(/["“”«»\s]+$/, '')     // comillas de cierre pegadas
    .trim();
}

// Segmentos { label, text } a partir de las etiquetas RUTA...: la
// etiqueta puede ir sola en su línea o abrir el texto en la misma
// línea («Ruta buena: ...»). Lo que haya antes de la primera
// etiqueta (saludos, «aquí tienes...») se descarta. Si ninguna
// etiqueta está al principio de una línea, se aceptan las etiquetas
// en línea con dos puntos dentro de un solo párrafo.
function routeSegmentsByLabel(text) {
  const raw = String(text || '');
  // Ojo: el separador entre RUTA y la etiqueta puede ser espacio o
  // guión bajo (el formato del contrato es RUTA_BUENA) y tras la
  // etiqueta NO sirve \b, porque «_» también es carácter de palabra.
  const markerLine = /^[ \t]*(?:#{1,6}[ \t]*)?(?:\*\*|__)?[ \t]*\[?[ \t]*RUTA[\s_\-]*(?:N[º°.]?[\s_\-]*)?(BUENA|NEUTRAL|MALA|1|2|3)(?![a-záéíóúüñ])[ \t]*(?:\*\*|__)?[ \t]*\]?[ \t]*[:.\-–—]?[ \t]*(.*)$/i;
  const segments = [];
  let current = null;
  for (const line of raw.split('\n')) {
    const m = line.match(markerLine);
    if (m) {
      current = { label: routeLabelType(m[1]), parts: [m[2] || ''] };
      segments.push(current);
    } else if (current) {
      current.parts.push(line);
    }
  }
  if (segments.length) {
    return segments.map(s => ({ label: s.label, text: s.parts.join(' ') }));
  }
  const inline = /(?:\*\*|__)?\s*\[?\s*RUTA[\s_\-]*(?:N[º°.]?[\s_\-]*)?(BUENA|NEUTRAL|MALA|1|2|3)(?![a-záéíóúüñ])\s*(?:\*\*|__)?\s*\]?\s*:\s*/gi;
  const matches = [...raw.matchAll(inline)];
  return matches.map((m, i) => ({
    label: routeLabelType(m[1]),
    text: raw.slice(m.index + m[0].length, i + 1 < matches.length ? matches[i + 1].index : undefined)
  }));
}

// Segmentos sin etiqueta: una ruta por línea (lista numerada, con
// viñetas o párrafos sueltos). Se descartan las líneas de relleno
// (encabezados tipo «Aquí tienes las rutas:») y las demasiado cortas.
function routeSegmentsByLines(text) {
  return String(text || '')
    .split('\n')
    .map(l => l.replace(/^[ \t]*(?:[-*•·]|\d+[.)])[ \t]*/, '').trim())
    .filter(l => !/^\[?\s*RUTA[\s_\-]*(BUENA|NEUTRAL|MALA|\d)\s*\]?$/i.test(l.replace(/\*\*|__/g, '').trim()))
    .filter(l => l.length >= 8)
    .filter(l => !(l.endsWith(':') && l.length < 80))
    .filter(l => !/^(aquí tienes|claro[,!.]?|por supuesto|estas son|espero que)/i.test(l))
    .map(l => ({ label: null, text: l }));
}

// Último recurso: un solo párrafo con la numeración en línea
// («1. ... 2. ... 3. ...»), que es como el modelo fundía antes las
// tres rutas en un único bloque.
function routeSegmentsInlineNumbered(text) {
  const flat = String(text || '').replace(/\s+/g, ' ');
  const matches = [...flat.matchAll(/(?:^|\s)(\d)\s*[.)]\s+/g)]
    .filter(m => ROUTE_NUMBER_TO_TYPE[m[1]]);
  if (matches.length < 2 || matches[0][1] !== '1') return [];
  return matches.map((m, i) => ({
    label: routeLabelType(m[1]),
    text: flat.slice(m.index + m[0].length, i + 1 < matches.length ? matches[i + 1].index : undefined)
  }));
}

// Asigna los tipos buena/neutral/mala: primero mandan las etiquetas
// que traiga cada segmento; los que no traen ocupan, en orden, los
// tipos que queden libres. Descarta textos cortísimos y duplicados.
function assignRouteTypes(segments) {
  const clean = [];
  const seen = new Set();
  for (const s of segments || []) {
    const text = cleanRouteText(s && s.text);
    if (text.length < 8 || seen.has(text)) continue;
    seen.add(text);
    clean.push({ label: (s && s.label) || null, text });
  }
  const byType = {};
  const claimed = new Set();
  for (const s of clean) {
    if (s.label && !byType[s.label]) {
      byType[s.label] = s.text;
      claimed.add(s.text);
    }
  }
  const pool = clean.map(s => s.text).filter(t => !claimed.has(t));
  const out = [];
  for (const type of ROUTE_TYPE_IDS) {
    const text = byType[type] || pool.shift();
    if (text) out.push({ type, text });
  }
  return out;
}

function parseRoutes(text) {
  const raw = String(text || '');
  if (!raw.trim()) return [];
  // 1) JSON: un array de textos u objetos, o un objeto con .routes.
  try {
    const parsed = JSON.parse(raw);
    const arr = Array.isArray(parsed) ? parsed
      : (parsed && Array.isArray(parsed.routes) ? parsed.routes : null);
    if (arr) {
      const segments = arr.map(item => {
        if (typeof item === 'string') return { label: null, text: item };
        if (item && typeof item === 'object') {
          return {
            label: routeLabelType(item.type || item.tipo || item.label),
            text: item.text || item.texto || item.route || item.ruta || ''
          };
        }
        return null;
      }).filter(Boolean);
      const out = assignRouteTypes(segments);
      if (out.length) return out;
    }
  } catch { /* no era JSON, seguimos con las etiquetas */ }
  // 2) Etiquetas RUTA... (el formato del contrato).
  const byLabel = assignRouteTypes(routeSegmentsByLabel(raw));
  if (byLabel.length >= 3) return byLabel;
  // 3) Una ruta por línea.
  const byLines = assignRouteTypes(routeSegmentsByLines(raw));
  if (byLines.length >= 3) return byLines;
  // 4) Numeración en línea dentro de un solo bloque.
  const inlineNum = assignRouteTypes(routeSegmentsInlineNumbered(raw));
  if (inlineNum.length >= 3) return inlineNum;
  // Nada produjo las 3: se devuelve lo mejor que haya y el llamador
  // decide (en modo rutas: reintento ya hecho → error, nunca una
  // lista parcial disfrazada de buena).
  return [byLabel, byLines, inlineNum].sort((a, b) => b.length - a.length)[0];
}
