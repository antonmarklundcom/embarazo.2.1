# Mi Bebé 🪺

> Planning and process docs live under [`docs/`](docs/INDEX.md) — start at
> `docs/INDEX.md`, the entrance to all of it.

Current continuation: [Opus handoff, 16 October 2026](docs/OPUS-HANDOFF-2026-10-16.md) — approved design, finished image budget, verification, protected contracts and next plan. Read the latest owner manual for actual PR/deployment status.

Una PWA de embarazo, gratuita e instalable, hecha para Paraguay. Con cuenta,
seguí tu embarazo en familia — invitá a tu pareja o a tu familia y compartí
lo que vos elijas. El seguimiento personal requiere una cuenta; sin cuenta,
las guías y la información de emergencia siguen disponibles.

Mi Bebé no es una app global traducida: el contenido, la logística (carné
perinatal, IPS vs. sanatorio privado, trámites del Registro Civil, vacunas PAI,
derechos laborales) y el directorio están pensados para cómo funciona el
embarazo acá. Funciona offline, con poca data, y se instala desde un link.

Tiene dos modos (elegibles en el onboarding y cambiables desde **Ajustes** sin
perder datos):

- **Estoy embarazada** — seguimiento semana a semana (la semana grande es la
  amigable, "Semana 18", con la convención médica de semanas completas debajo,
  "17 semanas y 2 días"), herramientas y el resumen para el control prenatal.
- **Estoy planeando / buscando** — calendario menstrual, días fértiles
  estimados (es una estimación, **no** un método anticonceptivo) y checklist
  preconcepción.

Con tu cuenta, tus datos se respaldan y se sincronizan entre dispositivos,
y podés invitar a tu pareja o familia a seguir el embarazo por un link de
WhatsApp — cada rol ve solo lo que vos decidís compartir. El ingreso con
Google y el consentimiento explícito de datos de salud se conservan. La
presentación pública explica el valor de la app antes del ingreso; no habilita
seguimiento personal anónimo. El modo local sin proveedor se usa solamente
para desarrollo y pruebas explícitas, no para eludir los requisitos de producción.

---

## Desarrollo local

Requisitos: Node.js 22.x LTS.

```bash
npm install
cp .env.example .env        # completá los valores mínimos (ver abajo)
npm run dev                 # http://localhost:3000
```

Otros comandos:

```bash
npm run build               # build de producción (verifica tipos + genera el SW)
npm start                   # sirve el build de producción
npm test                    # tests (pregnancy math + whitelist de la API)
node scripts/gen-icons.mjs  # regenera los iconos PWA en public/icons/
```

> El service worker (Serwist) está **desactivado en desarrollo**. Para probar el
> comportamiento offline / instalable, usá `npm run build && npm start`.

Verificación completa en un solo comando (antes de subir cambios):

```bash
npm run verify                  # tsc, lint, vitest, test:db, test:mysql opcional, validate:content y build
npm run verify -- --skip-build  # igual, sin el build de producción (más rápido)
npm run verify -- --e2e all      # después del build, también todos los specs de Playwright
npm run verify -- --e2e "e2e/ya-nacio.spec.ts e2e/onboarding.spec.ts"  # solo esos specs
```

Corre cada paso en orden y se detiene en el primero que falla. La salida de cada paso
queda en `verify-logs/` (ignorado por git); `--logs <dir>` la guarda en otra carpeta.
`--e2e` agrega un paso final con `playwright test` contra el build (no combina con
`--skip-build`); sin esa opción el comportamiento es el de siempre.

Para incluir MySQL en `verify`, definí `TEST_DATABASE_URL` en la terminal con una URL MySQL sin parámetros.
Usá una base descartable en `127.0.0.1` cuyo nombre termine en `_test` y un usuario con acceso solo a esa base.
La suite vacía la base antes de cada prueba, salvo el historial de migraciones.
El log de `verify` omite la salida de MySQL para proteger las credenciales. Para ver por qué falló una prueba, ejecutá `npm run test:mysql` en la misma terminal.

## Variables de entorno (`.env`)

```ini
# --- MÍNIMO VIABLE (lanzar con esto) ---
NEXT_PUBLIC_APP_URL=                 # URL pública, ej. https://app.tudominio.com.py
NEXT_PUBLIC_BUSINESS_WHATSAPP=       # +595... contacto de respaldo
NEXT_PUBLIC_MEDICAL_REVIEWER=        # sin efecto desde F22: la revisión se registra por texto en lib/seed/approvals.json
NEXT_PUBLIC_SITE_URL=                # sitio SEO; por defecto https://embarazo.com.py (canonicals, /conoce 301)

# --- GOOGLE PLAY / TWA (opcional; sin esto assetlinks.json devuelve []) ---
TWA_PACKAGE_NAME=                    # ej. py.com.embarazo.app
TWA_SHA256_FINGERPRINTS=             # clave de subida,clave de firma de Play (ambas, separadas por coma)

# --- CUENTAS (opcional; sin esto la app corre en modo local) ---
DATABASE_URL=                        # mysql://... ; sin valor = solo dispositivo
AUTH_SECRET=                         # openssl rand -base64 32
AUTH_URL=                            # https://... (solo producción)
AUTH_GOOGLE_ID=
AUTH_GOOGLE_SECRET=
AUTH_FACEBOOK_ENABLED=false          # requiere verificación de negocio en Meta
AUTH_FACEBOOK_ID=
AUTH_FACEBOOK_SECRET=

# --- OPCIONALES (la app funciona sin esto) ---
SHEETS_WEBHOOK_URL=                  # atribución de clics opcional; sin valor = redirección directa
RESEND_API_KEY=                      # correos de la cuenta (recuperación + confirmación); sin valor = no se envía
RESEND_FROM_EMAIL=no-reply@embarazo.com.py  # remitente; sin valor = ese mismo default
```

`SHEETS_WEBHOOK_URL` es **opcional**: la app corre por completo sin ella.

`RESEND_API_KEY` y `RESEND_FROM_EMAIL` también son **opcionales y degradan a
ausente por diseño**, y hoy las comparten **dos** funciones:

1. «¿Olvidaste tu contraseña?» (`/cuenta/olvide` → `/cuenta/restablecer`).
2. La confirmación del correo al crear una cuenta con correo + contraseña
   (`/cuenta/verificar`).

Con `RESEND_API_KEY` sin valor no hay transporte de correo, la app compila y
corre igual, las pantallas siguen renderizando y cada acción avisa que no está
disponible en lugar de fingir que envió un correo. No hay chequeo de build que lo
exija (`lib/launchChecks.ts` solo bloquea por el canal de contacto de
`/borrar-cuenta`, que Play exige).

**Confirmar el correo no es requisito para entrar.** `authorize()` en
`lib/server/auth.ts` no mira `users.emailVerified`, a propósito: toda cuenta
creada antes de esta función tiene `null` ahí para siempre y no existe forma
honesta de rellenarlo, así que exigirlo dejaría afuera a todos los usuarios
existentes. Si el envío falla, la cuenta se crea igual.

El **enlace** del correo se arma con `NEXT_PUBLIC_APP_URL` (o `AUTH_URL`), nunca
con el `Host` del pedido: leer el header sería la inyección de host clásica
contra este flujo, donde alguien pide un reset para otra persona y el enlace
legítimo que ella recibe entrega el token al servidor del atacante. Sin
`NEXT_PUBLIC_APP_URL` no hay enlace posible y la recuperación se reporta como no
disponible.

`RESEND_FROM_EMAIL` apunta al **dominio raíz** (`embarazo.com.py`), separado del
subdominio de la app (`app.embarazo.com.py`): los registros SPF/DKIM/DMARC viven
en la raíz. El token del enlace de reset vence en 30 minutos, el de confirmación
en 24 horas, los dos se usan una sola vez, y en la base de datos se guarda solo
su hash SHA-256 (tabla `verificationTokens`) — nunca el token en claro, igual que
`passwordHash`. Un reset exitoso además incrementa `sessionVersion`, o sea cierra
la sesión en todos los dispositivos; una confirmación no toca nada más que
`users.emailVerified`.

Las dos funciones comparten la tabla `verificationTokens` pero **no el
`identifier`**: el reset usa el correo tal cual y la confirmación usa
`verify:<correo>`. Sin ese prefijo, pedir un enlace de confirmación borraría el
token de reset vivo del mismo correo (cada flujo limpia sus filas por
`identifier` antes de escribir la nueva), que es exactamente lo que le pasaría a
alguien que olvida la contraseña que eligió dos minutos antes. Lo cubre
`lib/server/emailVerification.test.ts`.

Las variables de cuentas también son opcionales. Con `AUTH_SECRET`,
`AUTH_GOOGLE_*` o `DATABASE_URL` sin valor, la app corre completa en modo
**"seguir sin cuenta"**: `/cuenta` explica que el ingreso no está activo,
`/ajustes` muestra el bloque de cuenta en su estado local, y
`/api/auth/*` responde 404 en lugar de fallar
(ARCHITECTURE.md §4.2). Es la configuración con la que corre CI.

### Configurar el cliente OAuth de Google

En Google Cloud Console → *APIs & Services* → *Credentials* → *OAuth client
ID* (tipo **Web application**):

- **Authorized JavaScript origins**: `https://tu-dominio.com.py`
  (y `http://localhost:3000` para desarrollo).
- **Authorized redirect URIs**:
  `https://tu-dominio.com.py/api/auth/callback/google`
  (y `http://localhost:3000/api/auth/callback/google`).

Los alcances son los que Auth.js pide por defecto — `openid`, `email`,
`profile` — y no se amplían nunca: de Google solo se guardan nombre, correo
y foto de perfil (ARCHITECTURE.md §4.7).

**Facebook** queda detrás de `AUTH_FACEBOOK_ENABLED`. Mientras esté en
`false` o sin valor, el proveedor no existe: no aparece en `/cuenta`, no se
registra en Auth.js y no bloquea nada. Meta exige verificación de negocio y
revisión de la app —que tarda semanas y necesita la política de privacidad
publicada— antes de poder activarlo.

## Cómo editar el contenido

Todo el contenido vive tipado dentro de `lib/` — no hay base de datos ni CMS:

| Qué | Archivo | Forma |
| --- | --- | --- |
| Semanas 1–42 | `lib/weeks.ts` | `{ week, trimester (derivado), sizeComparison, lengthCm?, weightG?, milestone, tip }` |
| Tips diarios | `lib/dailyTips.ts` | `{ id, text, trimester }` (trimester 0 = todos) |
| Departamentos | `lib/departments.ts` | `{ slug, name }` |
| Guías (8 artículos) | `lib/seed/articles.ts` | `{ slug, title, excerpt, html, date, author, reviewedBy?, cluster? }` |
| Directorio ("Cerca tuyo") | `lib/seed/directory.json` | `DirectoryListing` (ver `lib/types.ts`) |
| Categorías del directorio | `lib/directoryCategories.ts` | etiquetas es-PY por categoría |
| Eventos | `lib/seed/events.ts` | `EventItem` (ver `lib/types.ts`) |
| Patrocinios | `lib/seed/placements.json` | `AdPlacement` (ver `lib/types.ts`) |
| Checklists | `lib/checklists.ts` | grupos de `{ key, label }` |
| Checklist preconcepción | `lib/preconception.ts` | `{ key, label, detail, source }` |
| Videos | `lib/seed/videos.ts` | `VideoItem` (ver `lib/types.ts`) |

> El directorio, los eventos, los patrocinios y los **videos** incluidos son
> **placeholders** (nombres inventados, números `+595` de ejemplo, IDs de
> YouTube de ejemplo). Reemplazalos por listados reales y consentidos antes de
> lanzar. Los videos se embeben vía `youtube-nocookie.com` (privacidad mejorada);
> editá `lib/seed/videos.ts` para cambiar título, tema, trimestre y `youtubeId`.
>
> El directorio admite estas categorías: `sanatorio`, `obstetra`, `ecografia`,
> `cordon`, `pediatra`, `lactancia`, `vacunatorio`, `tienda_bebe`, `farmacia`.
> Los eventos usan `type`: `charla`, `taller`, `feria`, `clase`, `encuentro`.
> Las fechas de los eventos seed se calculan relativas a "hoy" para mantener una
> mezcla realista de próximos y pasados; para datos reales usá timestamps fijos.

`lib/wordpress.ts` devuelve el contenido seed del repositorio. El contenido
**vive en git a propósito**: se valida en el build (G1) y entra en la precarga
del service worker, que es lo que hace que la app funcione sin internet. No hay
CMS externo y no está previsto uno.

## Qué funciona offline

Precargado para uso sin conexión:

- El shell de la app (navegación, header).
- Las **42 páginas** de semana (`/semana/1` … `/semana/42`).
- Las **8 guías**.
- El **tip de hoy** y los **eventos** (datos seed en el repo).
- **Tus derechos y beneficios** (`/derechos`): navegador de derechos (Ley
  5508, Ley 7383/2024, IPS, gratuidad, Tekoporã) con las fechas de licencia
  calculadas localmente.
- **Emergencia** (`/emergencia`, botón SOS del header): 141/911 con un toque,
  señales de alarma (castellano + guaraní) y tus contactos guardados.
- Las herramientas (**Síntomas y ánimo, Diario, Diario de fotos, Carné
  perinatal, Pataditas, Contracciones, Peso, Checklist**) están precargadas
  (sus rutas están en la lista del service worker) y funcionan 100% offline:
  los datos son locales (IndexedDB). Sin internet, el acceso a tus registros lo
  decide la verificación de cuenta ya guardada en el dispositivo
  (`AccountEntryGate`); las pantallas que muestran tu cuenta o tu familia
  (`/cuenta`, `/familia`, `/ajustes`, `/admin`) nunca se guardan en caché.

Con estrategia *network-first* + caché de respaldo:

- `/api/v1/placements` y `/api/v1/directory` (si hay red, traen lo último; si
  no, usan lo cacheado).

**No** disponible offline: la primera carga del directorio/patrocinios si nunca
se cargaron antes con conexión.

## Qué se guarda en el dispositivo

Todo lo personal vive primero en IndexedDB (Dexie) — es la fuente de verdad y
la app funciona 100% offline con o sin cuenta:

- Perfil (departamento, ciudad, **modo de uso**: embarazada o planeando) y datos
  del embarazo (última regla, fecha probable de parto). La fecha es editable
  desde **Ajustes**.
- **Fecha del próximo control prenatal** (recordatorio in-app, sin push).
- **Registros de síntomas y ánimo** (diario), con nota opcional cifrada si hay
  PIN.
- **Fotos de la panza** (Blob redimensionado a ~1280px).
- **Copia del carné perinatal** (fotos de las páginas) y **datos clave**
  (grupo sanguíneo, alergias, notas).
- **Contactos de emergencia** (sanatorio y persona de confianza).
- Pataditas, contracciones, peso y checklists.
- **Calendario menstrual** (modo planeando): reglas registradas y promedios de
  ciclo (`cycles` + `cycleSettings`).

El **Resumen para mi control prenatal** (`herramientas/resumen`) solo organiza
estos datos locales en una hoja imprimible; no interpreta nada, y se comparte
únicamente cuando la persona lo imprime o lo muestra.

"Borrar todos mis datos" (en Ajustes) elimina toda la base local y el PIN.

## Privacidad y cuentas

**Sin cuenta** ("seguir sin cuenta"), la app es 100% local: nada de lo de
arriba sale del teléfono. Lo único que viaja al servidor en ese modo es el
**trimestre** (1|2|3) derivado y el **departamento** guardado, para mostrar
recursos cercanos — la API rechaza con `400` cualquier otro parámetro. Sin
cookies de seguimiento, sin SDK de analítica.

**Con cuenta** (Google, opcional), el dispositivo sigue siendo la fuente de
verdad, pero tus datos de salud se sincronizan al servidor como respaldo y
para compartirlos entre tus propios dispositivos: viajan como un sobre
opaco que el servidor guarda y devuelve pero nunca lee ni indexa
(`docs/ARCHITECTURE.md` §4). Family sharing es opt-in por campo: vos elegís
qué ve tu pareja o familia (por ejemplo peso o pataditas); las notas del
diario nunca se comparten. Las fotos se quedan en el teléfono salvo que la
usuaria active «Copia de tus fotos» — un opt-in aparte, con almacenamiento
de objetos y URLs firmadas de vida corta (`docs/ARCHITECTURE.md` §4.4).

En ambos modos:

- PIN opcional que cifra las notas del diario con WebCrypto (PBKDF2 + AES-GCM).
  Es cifrado del navegador, no de grado bancario: depende también de la
  seguridad del teléfono.
- "Borrar todos mis datos" (en Ajustes) elimina toda la base local y el PIN;
  con cuenta, eliminarla borra también las filas del servidor
  (`docs/ARCHITECTURE.md` §8).

## Despliegue (Hostinger — Node.js Web App)

1. hPanel → **Websites → Add Website → Node.js Apps → Import Git Repository**.
2. Branch `main`, preset **Next.js** (autodetectado), root `./`.
3. Node version: **LTS actual (22.x)**, no el mayor más nuevo.
4. Agregá las variables de entorno en el panel (nunca commitees secretos).
5. **Deploy** y luego atá el dominio (se recomienda un subdominio, ej.
   `app.tudominio.com.py`).
6. Build/start estándar (`npm run build` / `npm start`).

CI en cada push: `npm ci && npm run build` (ver `.github/workflows/ci.yml`).

> El filesystem del host es **efímero**: ninguna ruta del código escribe
> archivos persistentes en el servidor.

## Aviso médico

Nido es una herramienta **informativa** y de acompañamiento. No reemplaza la
atención de un profesional de la salud y no realiza diagnósticos. Ante cualquier
duda o síntoma, contactá a tu sanatorio.
