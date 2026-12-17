# GigaChat — Guía de despliegue (desde el teléfono)

Esta es la versión **externa y pública** de GigaChat: se abre en cualquier navegador
(Brave, Chrome…), sin depender de Muse. Todo gratis.

Qué incluye el proyecto:

| Archivo / carpeta | Qué es |
|---|---|
| `index.html`, `app.js`, `styles.css` | La app (una sola página, sin nada que compilar) |
| `api/chat.js` | La puerta segura hacia la IA (la clave vive solo en el servidor) |
| `schema.sql` | Las tablas para Supabase (se pega una vez en el editor SQL) |
| `vercel.json`, `package.json` | Configuración mínima para Vercel |

Orden de los pasos: **1) Supabase → 2) GitHub → 3) Vercel → 4) Conectar Supabase con tu dominio → 5) Clave de la IA.**

---

## Paso 0 — Conseguir la clave gratuita de la IA (Groq)

La app habla con la IA a través de Groq (gratis, sin tarjeta).

1. Abre **console.groq.com** en Brave e inicia sesión (puedes entrar con tu cuenta de Google).
2. Ve a **API Keys** → **Create API Key**.
3. Ponle un nombre, por ejemplo `gigachat`, y créala.
4. **Copia la clave y guárdala en tu nota segura** (como hiciste con las de Supabase).
   Solo se muestra una vez. **Nunca la pegues en ningún chat.**
5. La usarás en el Paso 3, dentro de Vercel. La clave va SOLO ahí:
   en el navegador de los visitantes jamás aparece.

> Si algún día quieres otro proveedor compatible (OpenAI, OpenRouter, etc.),
> no hay que tocar código: se cambian las variables `AI_BASE_URL` y `AI_MODEL` en Vercel.

---

## Paso 1 — Crear las tablas en Supabase

Tu proyecto Supabase **GigaChat** ya existe (`uvgxleozrclrnfpgnsfv`).

1. Abre **supabase.com** → tu proyecto **GigaChat**.
2. Menú **SQL Editor** → **New query**.
3. Pega **todo** el contenido del archivo `schema.sql` de este proyecto.
4. Toca **Run**. Debe decir que se ejecutó sin errores.
5. (Opcional, para comprobar) Ve a **Table Editor**: verás las tablas
   `profiles`, `characters`, `chats`, `messages`, `story_characters`,
   `comments`, `character_saves` y `reports`, y en `characters` los 8 personajes integrados.

Esto activa además la seguridad por filas (RLS): cada usuario solo puede
ver y tocar **sus** chats, mensajes y perfil.

---

## Paso 2 — Subir el proyecto a GitHub

GitHub guarda el código y Vercel lo lee de ahí. Todo desde el navegador del teléfono.

1. Abre **github.com** → crea tu cuenta gratuita (o inicia sesión).
2. Toca **+** (arriba) → **New repository**.
   - Nombre: `gigachat`
   - Déjalo en **Public**.
   - Toca **Create repository**.
3. En la página del repo vacío, toca el enlace **uploading an existing file**.
4. Sube estos archivos (uno por uno o seleccionando varios):
   `index.html`, `app.js`, `styles.css`, `schema.sql`, `vercel.json`,
   `package.json`, `README-DESPLIEGUE.md`.
5. Para la carpeta de la IA: vuelve a la raíz del repo → **Add file** →
   **Create new file** → escribe como nombre exactamente `api/chat.js`
   (GitHub crea la carpeta sola) → pega el contenido de `api/chat.js` → **Commit**.
6. Comprueba que en la raíz del repo se ven los archivos y la carpeta `api`.

---

## Paso 3 — Publicar en Vercel

1. Abre **vercel.com** → **Sign Up** → **Continue with GitHub** (usa la cuenta del Paso 2).
2. **Add New… → Project** → elige el repo `gigachat` → **Import**.
3. Antes de desplegar, abre **Environment Variables** y añade:
   - **Name:** `AI_API_KEY` — **Value:** la clave de Groq del Paso 0.
   - (Opcional) `AI_BASE_URL` = `https://api.groq.com/openai/v1`
   - (Opcional) `AI_MODEL` = `llama-3.3-70b-versatile`
4. Toca **Deploy** y espera a que termine (1–2 minutos).
5. Vercel te dará tu dirección pública, parecida a:
   `https://gigachat-xxxx.vercel.app`
   **Esa es la dirección de tu app.** Ábrela: debe cargar GigaChat en el navegador.

> Si cambias la clave de la IA más adelante: Vercel → tu proyecto →
> **Settings → Environment Variables** → edita `AI_API_KEY` → y en
> **Deployments** toca **Redeploy** para que tome el cambio.

---

## Paso 4 — Autorizar tu dominio en Supabase (para que funcione el login de Google)

Igual que hiciste con la dirección interna, pero ahora con tu dominio público de Vercel:

1. Supabase → tu proyecto → **Authentication → URL Configuration**
   (directo: `supabase.com/dashboard/project/uvgxleozrclrnfpgnsfv/auth/url-configuration`).
2. **Site URL:** pega tu dirección de Vercel, por ejemplo
   `https://gigachat-xxxx.vercel.app/`
   → **Save changes**.
3. **Redirect URLs → Add URL** → añade estas dos → **Save URLs**:
   - `https://gigachat-xxxx.vercel.app/`
   - `https://gigachat-xxxx.vercel.app/**`
4. Listo: ahora "Continuar con Google" vuelve a tu app sin rebotes.
   La primera vez te pedirá crear tu **@usuario** y nombre visible.

> Nota: el proveedor Google ya quedó activado en Supabase y el consentimiento
> está en modo Prueba con tu correo como usuario de prueba. Cuando quieras
> invitar a más personas, hay que **publicar la app de consentimiento** en
> Google Cloud (Google Auth Platform → Audience → Publish app).

---

## Paso 5 — Probar todo

1. Abre tu dirección de Vercel en Brave: puerta +18 → entra como invitado →
   abre un chat con Valeria y envía un mensaje. Si responde, la IA está conectada.
2. Sal y entra con **Continuar con Google**: debe volver a la app y pedirte tu @usuario.
3. En Supabase → **Table Editor → profiles** debe aparecer tu perfil.
4. Crea un personaje desde la pestaña **Crear** y comprueba que aparece en **Explorar**.

### Si algo falla

- **"Falta la clave de la IA en el servidor"** → falta `AI_API_KEY` en Vercel o no se hizo Redeploy tras añadirla.
- **El login vuelve a localhost o da error de redirección** → revisa el Paso 4: Site URL y Redirect URLs deben ser tu dominio de Vercel, letra por letra.
- **Los personajes integrados no salen** → no se ejecutó `schema.sql` (Paso 1) o falló a mitad; vuelve a ejecutarlo completo.
- **Error 401/403 al guardar datos** → normalmente es RLS sin las políticas: vuelve a ejecutar `schema.sql` completo (es seguro repetirlo: usa `if not exists` y recrea las políticas).

---

## Cómo funciona (resumen)

- La app es estática + una función serverless (`/api/chat`). Sin build, sin dependencias.
- **Supabase** = cuentas (Google) + base de datos, con RLS por usuario.
- **Groq** (u otro proveedor compatible con OpenAI) = la IA, tras `/api/chat`.
  La clave solo existe en Vercel.
- **Invitados**: no se fuerza registro; sus datos viven en el navegador del dispositivo.
- Todo gratis: Vercel Hobby, Supabase Free y el nivel gratuito de Groq.
