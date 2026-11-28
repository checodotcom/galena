// Acceso con clave a las propuestas (/propuesta/<slug>/…).
//
// Cada propuesta tiene su clave: una frase de 4 palabras. Del lado del Worker
// solo vive su hash (PBKDF2) en el secreto CLAVE_<SLUG> (por ejemplo
// CLAVE_ENTORNO); nunca en el repo. Se genera con: node scripts/clave.mjs <slug>
//
//   GET  /propuesta/<slug>/…        con cookie válida sirve la página; sin ella, el formulario de clave
//   POST /propuesta/<slug>/acceso   revisa la clave y, si es correcta, pone la cookie (7 días)
//
// La cookie es HttpOnly y va firmada con el propio hash de la clave: si la clave
// cambia, todas las cookies anteriores dejan de valer.
// Intentos: 5 por minuto por IP (binding LIMIT_ACCESO) y, entre todas las IP,
// 20 fallos en 15 minutos bloquean la propuesta durante 15 minutos (KV).
import { limitado } from './utils.js';

const DIAS = 7;
const MAX_FALLOS = 20;
const VENTANA = 900; // segundos
const enc = new TextEncoder();

// Lo único de la propuesta que se sirve sin clave: lo que necesita el formulario.
const PUBLICO = [/^assets\/fonts\//, /^assets\/galena-logo-negro\.svg$/, /^assets\/favicon\.svg$/];

const secretoDe = (env, slug) => env[`CLAVE_${slug.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`];
const hex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
const deB64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

// Sin acentos, en minúsculas y con cualquier separador igual a un espacio:
// "Nube-Cobre  Faro   Lluvia" y "nube cobre faro lluvia" son la misma clave.
export const normalizar = (frase) =>
  frase.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

function iguales(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
  return d === 0;
}

async function derivar(frase, sal, iteraciones) {
  const llave = await crypto.subtle.importKey('raw', enc.encode(frase), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: sal, iterations: iteraciones }, llave, 256);
  return new Uint8Array(bits);
}

// El secreto tiene la forma pbkdf2$<iteraciones>$<sal base64>$<hash base64>.
export async function claveCorrecta(frase, secreto) {
  try {
    const [tipo, iter, sal, hash] = secreto.trim().split('$');
    if (tipo !== 'pbkdf2') return false;
    return iguales(await derivar(normalizar(frase), deB64(sal), Number(iter)), deB64(hash));
  } catch {
    return false;
  }
}

async function firmar(secreto, texto) {
  const llave = await crypto.subtle.importKey('raw', enc.encode(secreto), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(new Uint8Array(await crypto.subtle.sign('HMAC', llave, enc.encode(texto))));
}

const cookie = (request, nombre) => {
  const m = (request.headers.get('Cookie') ?? '').match(new RegExp(`(?:^|;\\s*)${nombre}=([^;]+)`));
  return m ? m[1] : null;
};

// ¿La petición trae una cookie de acceso vigente para esta propuesta?
export async function tieneAcceso(request, env, slug) {
  const secreto = secretoDe(env, slug);
  const valor = cookie(request, `prop_${slug}`);
  if (!secreto || !valor) return false;
  const [exp, firma] = valor.split('.');
  if (!(Number(exp) > Date.now()) || !firma) return false;
  return iguales(enc.encode(firma), enc.encode(await firmar(secreto, `${slug}.${exp}`)));
}

const texto = (mensaje, status) =>
  new Response(mensaje, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' } });

export async function handleAcceso(request, env, propuestas) {
  const url = new URL(request.url);
  const [, , slug = '', ...resto] = url.pathname.split('/');
  const ruta = resto.join('/');
  const p = propuestas[slug];
  if (!p) return texto('No encontrado', 404);

  const secreto = secretoDe(env, slug);
  if (!secreto || !env.PROPUESTAS) {
    // Falla cerrado: sin clave configurada la propuesta no se sirve.
    console.error('acceso: falta el secreto de clave o el KV de la propuesta');
    return texto('No disponible', 503);
  }

  if (request.method === 'POST' && ruta === 'acceso') return entrar(request, env, slug, p, secreto);
  if (request.method !== 'GET' && request.method !== 'HEAD') return texto('Método no permitido', 405);

  if (PUBLICO.some((re) => re.test(ruta))) return env.ASSETS.fetch(request);

  if (await tieneAcceso(request, env, slug)) {
    const original = await env.ASSETS.fetch(request);
    const respuesta = new Response(original.body, original);
    respuesta.headers.set('X-Robots-Tag', 'noindex');
    if ((respuesta.headers.get('Content-Type') ?? '').includes('text/html')) respuesta.headers.set('Cache-Control', 'private, no-store');
    return respuesta;
  }

  if (ruta === '' || ruta === 'index.html') return pagina(slug, p, null, 401);
  return texto('Se necesita la clave de la propuesta', 401);
}

async function entrar(request, env, slug, p, secreto) {
  if (await limitado(request, env, `acceso:${slug}`, 'LIMIT_ACCESO')) return pagina(slug, p, 'espera', 429);
  if (await env.PROPUESTAS.get(`bloqueo:${slug}`)) return pagina(slug, p, 'espera', 429);

  let frase = '';
  try {
    frase = String((await request.formData()).get('clave') ?? '').slice(0, 200);
  } catch {
    return pagina(slug, p, 'incorrecta', 400);
  }

  if (!(await claveCorrecta(frase, secreto))) {
    const fallos = Number((await env.PROPUESTAS.get(`fallos:${slug}`)) ?? 0) + 1;
    await env.PROPUESTAS.put(`fallos:${slug}`, String(fallos), { expirationTtl: VENTANA });
    if (fallos >= MAX_FALLOS) await env.PROPUESTAS.put(`bloqueo:${slug}`, '1', { expirationTtl: VENTANA });
    console.log(`acceso: clave incorrecta (${slug})`);
    return pagina(slug, p, 'incorrecta', 401);
  }

  const exp = Date.now() + DIAS * 86_400_000;
  const valor = `${exp}.${await firmar(secreto, `${slug}.${exp}`)}`;
  return new Response(null, {
    status: 303,
    headers: {
      Location: `/propuesta/${slug}/`,
      'Set-Cookie': `prop_${slug}=${valor}; Max-Age=${DIAS * 86_400}; Path=/; HttpOnly; Secure; SameSite=Lax`,
      'Cache-Control': 'no-store',
    },
  });
}

const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const AVISOS = {
  incorrecta: 'La clave no coincide. Revisa las cuatro palabras e inténtalo de nuevo.',
  espera: 'Demasiados intentos. Espera unos minutos y vuelve a probar.',
};

function pagina(slug, p, aviso, status) {
  return new Response(html(slug, p, aviso), {
    status,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' },
  });
}

function html(slug, p, aviso) {
  return `<!doctype html>
<html lang="es">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<meta name="theme-color" content="#E4DFD6">
<title>Propuesta privada · Galena</title>
<link rel="icon" href="/propuesta/${slug}/assets/favicon.svg" type="image/svg+xml">
<style>
@font-face{font-family:Urbanist;src:url(/propuesta/${slug}/assets/fonts/urbanist-variable.woff2) format("woff2");font-weight:100 900;font-display:swap}
:root{--bone:#E4DFD6;--ink:#141414;--ink-soft:#141414b3;--ink-line:#1414148c;--hairline:#14141424}
*{box-sizing:border-box;margin:0;padding:0}
html{background:var(--bone);color:var(--ink);font-family:Urbanist,system-ui,sans-serif;font-weight:400}
body{min-height:100dvh;display:grid;place-items:center;padding:clamp(24px,6vw,72px)}
main{width:min(100%,32rem);display:grid;gap:24px}
.logo{width:120px;height:auto;margin-bottom:32px}
h1{font-weight:200;font-size:clamp(2.25rem,7vw,3.5rem);line-height:1.1;letter-spacing:-.01em}
p{color:var(--ink-soft);line-height:1.5}
form{display:grid;gap:24px;margin-top:8px}
label{font-size:.75rem;letter-spacing:.12em;text-transform:uppercase}
.campo{display:flex;align-items:flex-end;gap:16px}
input{flex:1;min-width:0;min-height:44px;font:inherit;font-size:1.125rem;color:var(--ink);background:transparent;border:0;border-bottom:1px solid var(--ink-line);padding:8px 0;border-radius:0;outline:none}
input:focus{border-bottom-color:var(--ink)}
button:focus-visible{outline:2px solid var(--ink);outline-offset:4px}
.pegar{flex:none;display:none;padding:0 20px;background:transparent;color:var(--ink);border-color:var(--ink-line)}
.pegar[data-listo]{display:inline-block}
.pegar:hover{background:var(--ink);color:var(--bone)}
button{justify-self:start;min-height:44px;padding:0 32px;font:inherit;font-size:.75rem;letter-spacing:.12em;text-transform:uppercase;color:var(--bone);background:var(--ink);border:1px solid var(--ink);border-radius:999px;cursor:pointer}
button:hover{background:transparent;color:var(--ink)}
.error{color:var(--ink);border-top:1px solid var(--ink);padding-top:12px;font-size:.9375rem}
</style>
</head>
<body>
<main>
<img class="logo" src="/propuesta/${slug}/assets/galena-logo-negro.svg" alt="Galena" width="120" height="36">
<h1>Esta propuesta es privada</h1>
<p>Escribe la clave de cuatro palabras que te compartimos para ver la propuesta de ${esc(p.cliente)}.</p>
<form method="post" action="acceso">
<div>
<label for="clave">Clave</label>
<div class="campo">
<input id="clave" name="clave" type="text" autocomplete="off" autocapitalize="none" spellcheck="false" required autofocus aria-describedby="${aviso ? 'aviso' : ''}" ${aviso ? 'aria-invalid="true"' : ''}>
<button class="pegar" type="button" id="pegar">Pegar</button>
</div>
</div>
${aviso ? `<p id="aviso" class="error" role="alert">${AVISOS[aviso]}</p>` : ''}
<button type="submit">Entrar →</button>
</form>
</main>
<script>
// Botón "Pegar": solo aparece si el navegador deja leer el portapapeles.
// Sin JS o sin permiso, el campo funciona igual escribiendo o pegando a mano.
(() => {
  const boton = document.getElementById('pegar');
  const campo = document.getElementById('clave');
  if (!boton || !campo || !navigator.clipboard || !navigator.clipboard.readText) return;
  boton.dataset.listo = '';
  boton.addEventListener('click', async () => {
    try {
      const texto = (await navigator.clipboard.readText()).trim();
      if (texto) campo.value = texto.slice(0, 200);
    } catch {
      /* permiso negado: se queda el campo para pegar a mano */
    }
    campo.focus();
  });
})();
</script>
</body>
</html>`;
}
