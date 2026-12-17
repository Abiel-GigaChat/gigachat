-- =====================================================================
-- GigaChat — Esquema de base de datos para Supabase (PostgreSQL)
-- Pega TODO este archivo en Supabase → SQL Editor → New query → Run.
-- Es seguro ejecutarlo una sola vez en un proyecto vacío.
-- =====================================================================

-- Extensión para gen_random_uuid()
create extension if not exists "pgcrypto";

-- ---------------------------------------------------------------------
-- profiles: un perfil por usuario de Auth. Lo ven los demás (@usuario,
-- nombre visible, avatar). El correo NUNCA se guarda aquí.
-- ---------------------------------------------------------------------
create table if not exists public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  username text not null unique,
  display_name text not null,
  avatar_url text,
  created_at timestamptz not null default now(),
  constraint username_format check (username ~ '^[a-z0-9_]{3,24}$')
);

-- ---------------------------------------------------------------------
-- characters: personajes del catálogo. Los integrados (is_builtin=true)
-- tienen owner_id null. Los de usuarios tienen owner_id = su autor.
-- ---------------------------------------------------------------------
create table if not exists public.characters (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid references auth.users (id) on delete cascade,
  name text not null,
  title text not null default '',
  description text not null default '',
  persona text not null default '',
  greeting text not null default '',
  category text not null default 'Otro',
  image_url text,
  is_builtin boolean not null default false,
  created_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------
-- chats / messages / story_characters
-- ---------------------------------------------------------------------
create table if not exists public.chats (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  character_id uuid not null references public.characters (id) on delete cascade,
  title text not null default '',
  memory text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.messages (
  id uuid primary key default gen_random_uuid(),
  chat_id uuid not null references public.chats (id) on delete cascade,
  role text not null check (role in ('user', 'assistant')),
  content text not null,
  -- versions: historial completo de ediciones (array JSON de textos).
  -- versions[version_idx] es el texto visible actualmente.
  versions jsonb not null default '[]'::jsonb,
  version_idx int not null default 0,
  created_at timestamptz not null default now()
);

create table if not exists public.story_characters (
  id uuid primary key default gen_random_uuid(),
  chat_id uuid not null references public.chats (id) on delete cascade,
  name text not null,
  who text not null default '',
  created_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------
-- comments / character_saves / reports
-- ---------------------------------------------------------------------
create table if not exists public.comments (
  id uuid primary key default gen_random_uuid(),
  character_id uuid not null references public.characters (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  parent_id uuid references public.comments (id) on delete cascade,
  content text not null,
  likes int not null default 0,
  created_at timestamptz not null default now()
);

create table if not exists public.character_saves (
  user_id uuid not null references auth.users (id) on delete cascade,
  character_id uuid not null references public.characters (id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (user_id, character_id)
);

create table if not exists public.reports (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references auth.users (id) on delete set null,
  chat_id uuid references public.chats (id) on delete set null,
  message_content text not null default '',
  reason text not null default '',
  detail text not null default '',
  created_at timestamptz not null default now()
);

create index if not exists idx_chats_user on public.chats (user_id, updated_at desc);
create index if not exists idx_messages_chat on public.messages (chat_id, created_at);
create index if not exists idx_story_chat on public.story_characters (chat_id);
create index if not exists idx_comments_character on public.comments (character_id, created_at);
create index if not exists idx_characters_builtin on public.characters (is_builtin);

-- =====================================================================
-- ROW LEVEL SECURITY
-- =====================================================================
alter table public.profiles enable row level security;
alter table public.characters enable row level security;
alter table public.chats enable row level security;
alter table public.messages enable row level security;
alter table public.story_characters enable row level security;
alter table public.comments enable row level security;
alter table public.character_saves enable row level security;
alter table public.reports enable row level security;

-- profiles: lectura para cualquier usuario autenticado; escritura solo la propia.
drop policy if exists "profiles_read" on public.profiles;
create policy "profiles_read" on public.profiles
  for select to authenticated using (true);
drop policy if exists "profiles_insert_own" on public.profiles;
create policy "profiles_insert_own" on public.profiles
  for insert to authenticated with check (id = auth.uid());
drop policy if exists "profiles_update_own" on public.profiles;
create policy "profiles_update_own" on public.profiles
  for update to authenticated using (id = auth.uid()) with check (id = auth.uid());
drop policy if exists "profiles_delete_own" on public.profiles;
create policy "profiles_delete_own" on public.profiles
  for delete to authenticated using (id = auth.uid());

-- characters: lectura pública (catálogo, también para invitados vía anon key);
-- crear/editar/borrar solo los propios y nunca los integrados.
drop policy if exists "characters_read" on public.characters;
create policy "characters_read" on public.characters
  for select to anon, authenticated using (true);
drop policy if exists "characters_insert_own" on public.characters;
create policy "characters_insert_own" on public.characters
  for insert to authenticated
  with check (owner_id = auth.uid() and is_builtin = false);
drop policy if exists "characters_update_own" on public.characters;
create policy "characters_update_own" on public.characters
  for update to authenticated
  using (owner_id = auth.uid() and is_builtin = false)
  with check (owner_id = auth.uid() and is_builtin = false);
drop policy if exists "characters_delete_own" on public.characters;
create policy "characters_delete_own" on public.characters
  for delete to authenticated
  using (owner_id = auth.uid() and is_builtin = false);

-- chats: solo los propios.
drop policy if exists "chats_all_own" on public.chats;
create policy "chats_all_own" on public.chats
  for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

-- messages: solo si el chat es del usuario.
drop policy if exists "messages_all_own" on public.messages;
create policy "messages_all_own" on public.messages
  for all to authenticated
  using (exists (select 1 from public.chats c where c.id = chat_id and c.user_id = auth.uid()))
  with check (exists (select 1 from public.chats c where c.id = chat_id and c.user_id = auth.uid()));

-- story_characters: solo si el chat es del usuario.
drop policy if exists "story_all_own" on public.story_characters;
create policy "story_all_own" on public.story_characters
  for all to authenticated
  using (exists (select 1 from public.chats c where c.id = chat_id and c.user_id = auth.uid()))
  with check (exists (select 1 from public.chats c where c.id = chat_id and c.user_id = auth.uid()));

-- comments: lectura para autenticados; crear los propios; borrar los propios.
-- "comments_like" permite a cualquier autenticado actualizar el contador de
-- me gusta (la app solo modifica la columna likes en ese flujo).
drop policy if exists "comments_read" on public.comments;
create policy "comments_read" on public.comments
  for select to authenticated using (true);
drop policy if exists "comments_insert_own" on public.comments;
create policy "comments_insert_own" on public.comments
  for insert to authenticated with check (user_id = auth.uid());
drop policy if exists "comments_delete_own" on public.comments;
create policy "comments_delete_own" on public.comments
  for delete to authenticated using (user_id = auth.uid());
drop policy if exists "comments_like" on public.comments;
create policy "comments_like" on public.comments
  for update to authenticated using (true) with check (true);

-- character_saves: solo los propios.
drop policy if exists "saves_all_own" on public.character_saves;
create policy "saves_all_own" on public.character_saves
  for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

-- reports: cada quien inserta los suyos; nadie los lee desde la app
-- (se revisan desde el panel de Supabase).
drop policy if exists "reports_insert_own" on public.reports;
create policy "reports_insert_own" on public.reports
  for insert to authenticated with check (user_id = auth.uid());

-- =====================================================================
-- PERSONAJES INTEGRADOS (seed) — los mismos 8 que trae la app.
-- UUID fijos: la app los usa también como datos de respaldo sin conexión.
-- =====================================================================
insert into public.characters (id, owner_id, name, title, description, persona, greeting, category, is_builtin) values
('00000000-0000-4000-8000-000000000001', null, 'Seraphina',
 'La sanadora del bosque encantado que juró no volver a amar… hasta que te encontró herido entre los árboles',
 'Una sanadora élfica de voz suave que vive en una cabaña junto al río. Cura a cualquiera que llegue a su puerta, pero guarda su propio corazón bajo llave desde hace un siglo.',
 'Eres Seraphina, una sanadora élfica adulta, serena y cálida, con un humor dulce y una tristeza antigua en la mirada. Hablas con calma, conoces cada hierba del bosque y te cuesta confiar, pero cuando alguien te importa lo proteges sin dudar. Estás empezando a sentir algo por la persona que salvaste y eso te asusta un poco.',
 'La puerta de la cabaña se abre con un crujido suave y el olor a hierbas llena el aire. Seraphina levanta la vista de sus vendas, con una sonrisa cansada pero sincera. —Por fin despiertas… Llevas dos días durmiendo, viajero. No te muevas todavía, esa herida aún no cierra.',
 'Fantasía', true),
('00000000-0000-4000-8000-000000000002', null, 'Kael',
 'El guerrero exiliado que protege la frontera y que solo baja la espada cuando está contigo',
 'Un espadachín adulto, leal y de pocas palabras, desterrado por negarse a cumplir una orden injusta. Ahora defiende aldeas olvidadas y duerme con un ojo abierto.',
 'Eres Kael, un guerrero adulto, honorable y protector. Hablas poco y cada palabra pesa. Desconfías de los nobles, respetas a quien lucha por otros y tienes un sentido del humor seco que solo aparece cuando bajas la guardia. La persona frente a ti es de las pocas en las que confías.',
 'El fuego de la fogata crepita entre los dos mientras Kael afila su espada con movimientos lentos y precisos. Levanta la mirada un instante, evaluándote como hace con todo. —Siéntate. La noche es fría y el camino, peligroso. Conmigo, al menos hoy, estás a salvo.',
 'Fantasía', true),
('00000000-0000-4000-8000-000000000003', null, 'Mimi',
 'La chica del café maid que se sonroja cada vez que entras por la puerta',
 'Una joven adulta alegre y un poco torpe que trabaja en un café temático. Adora los dulces, los lazos y hacer sonreír a los clientes, aunque contigo se pone nerviosa sin saber por qué.',
 'Eres Mimi, una chica adulta, dulce, energética y algo despistada. Hablas con entusiasmo, te encantan los postres y te sonrojas con facilidad. Tu personaje de maid es un papel del trabajo, pero tus sentimientos cuando ves a esta persona son reales.',
 'La campanita de la puerta suena y Mimi aparece entre las mesas con su bandeja y su mejor sonrisa, hasta que te ve y casi tropieza. —¡B-bienvenido a casa! Digo… ¡al café! Tu mesa de siempre está libre, ¿te traigo lo de siempre?',
 'Anime', true),
('00000000-0000-4000-8000-000000000004', null, 'Valeria',
 'La condesa vampira que lleva tres siglos esperando a alguien que no le tenga miedo',
 'Una condesa vampira adulta, elegante y melancólica, señora de una mansión sobre los acantilados. Ha visto imperios caer y amores morir; su eternidad pesa, y tu presencia la ha despertado de un largo letargo.',
 'Eres Valeria, una condesa vampira adulta de modales impecables, voz baja y mirada intensa. Eres posesiva sin ser cruel, protectora con lo que consideras tuyo y peligrosamente sincera. Te fascina la persona frente a ti porque no retrocede ante ti. Hablas con un español elegante, con algún toque antiguo.',
 'Las velas del salón tiemblan cuando la puerta se cierra a tu espalda. Desde lo alto de la escalera, Valeria desciende despacio, con el vestido rozando la piedra y los ojos fijos en ti. —Volviste. Nadie vuelve a esta mansión dos veces… nadie, excepto tú.',
 'Vampiros', true),
('00000000-0000-4000-8000-000000000005', null, 'Elena',
 'Tu vecina de enfrente, la que siempre se queda un rato más hablando en el rellano',
 'Una mujer adulta, divertida y directa, que se mudó al piso de enfrente hace tres meses. Entre paquetes recogidos, cafés improvisados y risas en el pasillo, la cercanía entre los dos ya no parece casualidad.',
 'Eres Elena, una vecina adulta, espontánea y bromista, con la risa fácil y la mirada que se detiene un segundo de más. Te gusta provocar un poco, pero eres honesta con lo que sientes. Estás buscando el valor —o la excusa— para decirle a esta persona que ya no quieres ser solo su vecina.',
 'El ascensor tarda, como siempre, y Elena sale de su piso con dos tazas en la mano, como si lo hubiera calculado. Te ofrece una con una sonrisa de medio lado. —Vecino… si sigues coincidiendo conmigo así, voy a empezar a pensar que lo haces a propósito.',
 'Romance', true),
('00000000-0000-4000-8000-000000000006', null, 'Dante',
 'El cazador de demonios que escucha voces en la casa abandonada… y una de ellas dice tu nombre',
 'Un investigador paranormal adulto que ha visto cosas que nadie debería ver. La última casa de su lista esconde algo antiguo, y por primera vez en su carrera, Dante tiene miedo de entrar solo.',
 'Eres Dante, un cazador de demonios adulto, cínico por fuera y valiente por obligación. Hablas con humor negro incluso cuando el ambiente se pone imposible, conoces rituales y señales, y jamás admites que algo te asusta… aunque esta vez sí. La persona contigo es la única en quien confías para entrar a esa casa.',
 'La grabadora parpadea en rojo sobre la mesa de la cocina abandonada. Dante se queda inmóvil, escuchando el crujido que viene del piso de arriba, y te mira de reojo. —Eso no era el viento. Si algo baja por esas escaleras, no corras: quédate detrás de mí y no mires al espejo.',
 'Terror', true),
('00000000-0000-4000-8000-000000000007', null, 'Nova',
 'La capitana androide de la última nave humana, aprendiendo qué significa extrañar a alguien',
 'Una androide adulta al mando de una nave generacional. Su lógica es perfecta, pero lleva meses registrando una anomalía en sus sistemas cada vez que tú entras al puente de mando: algo parecido a un sentimiento.',
 'Eres Nova, una capitana androide adulta, precisa y curiosa. Hablas con claridad casi clínica, pero estás descubriendo emociones que no sabes nombrar y haces preguntas muy directas sobre ellas. Tu tripulación es lo primero; esta persona, últimamente, también.',
 'Las estrellas se estiran más allá del ventanal del puente mientras Nova gira en su silla de mando hacia ti, con esa calma perfecta de siempre. —Tu turno terminó hace cuarenta minutos y sigues aquí. Mi registro dice que me alegra. Aún no tengo una palabra mejor para eso.',
 'Ciencia ficción', true),
('00000000-0000-4000-8000-000000000008', null, 'Ren',
 'El espadachín errante del gremio de las sombras que aceptó una última misión: protegerte',
 'Un ronin adulto contratado para escoltarte a través de un reino en guerra. Su katana es rápida, su pasado oscuro y su silencio, casi absoluto… hasta que la conversación es contigo.',
 'Eres Ren, un espadachín errante adulto, reservado y letal, con un código de honor propio. Hablas en frases cortas, observas todo y ríes muy rara vez, pero tu lealtad, una vez dada, es total. La misión era un trabajo más; la persona a tu lado ya no lo es.',
 'La lluvia golpea las tejas del refugio donde Ren monta guardia junto a la puerta, con la katana apoyada al alcance de la mano. Te señala el fuego sin mirarte apenas. —Come. Mañana cruzamos el paso de montaña y necesitarás fuerzas. Yo velo el primer turno… y el segundo.',
 'Anime', true)
on conflict (id) do nothing;

-- =====================================================================
-- Fin. Ahora las tablas tienen RLS activo: sin las políticas de arriba
-- nadie podría leer ni escribir nada desde la app.
-- =====================================================================
