// Worker de Galena: sirve ./dist, atiende el formulario de contacto y la
// aceptación de propuestas (worker/propuestas.js).
// Lo que coincide con un archivo estático lo sirve Cloudflare directo, sin
// pasar por aquí; este script solo recibe el resto.
import { EmailMessage } from 'cloudflare:email';
import { handlePropuesta, PROPUESTAS } from './propuestas.js';
import { handleAcceso } from './acceso.js';
import { limitado, ipHash } from './utils.js';

const FROM = 'formulario@galena.agency';
const MAX = { name: 120, email: 200, company: 120, message: 5000 };
const PLAN_LABELS = { '01': '01 Inicial', '02': '02 Crecimiento', '03': '03 Élite' };
// Sin espacios, saltos de línea ni < > ": seguro para usarlo en Reply-To.
const EMAIL_PATTERN = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/;

const MOVED = {
  '/planes': '/pasado/planes/',
  '/cotizar': '/pasado/cotizar/',
  '/nosotros': '/pasado/nosotros/',
  '/estudios': '/pasado/estudios/',
  '/privacidad': '/pasado/privacidad/',
  '/servicios': '/pasado/planes/',
  '/contacto': '/pasado/cotizar/',
  '/galena': '/pasado/nosotros/',
};

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname === '/api/contact') return handleContact(request, env);
    if (pathname.startsWith('/api/propuesta/')) return handlePropuesta(request, env);
    // Las propuestas son privadas: el Worker responde antes que los archivos (assets.run_worker_first).
    if (pathname.startsWith('/propuesta/')) return handleAcceso(request, env, PROPUESTAS);
    // El sitio anterior se movió a /pasado/. Las rutas viejas (y las que ya
    // redirigían: /galena, /contacto, /servicios) van directo a su destino.
    const target = MOVED[pathname.replace(/\/$/, '')];
    if (target) return Response.redirect(new URL(target, request.url), 301);
    return env.ASSETS.fetch(request);
  },
};

async function guardarLead(request, env, lead) {
  if (!env.DB) return null;
  try {
    const referer = request.headers.get('Referer');
    let pagina = null;
    try { pagina = referer ? new URL(referer).pathname : null; } catch {}
    const r = await env.DB.prepare(
      `INSERT INTO leads (creado_en, nombre, correo, empresa, plan, mensaje, origen, pagina, pais, ip_hash)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)`
    ).bind(
      Date.now(), lead.name, lead.email, lead.company || null, lead.plan || null, lead.message,
      lead.fromHome ? 'home' : 'pasado', pagina, request.cf?.country ?? null, await ipHash(request, env)
    ).run();
    return r.meta?.last_row_id ?? null;
  } catch (error) {
    console.error('contact: no se pudo guardar el lead', error);
    return null;
  }
}

async function handleContact(request, env) {
  if (request.method !== 'POST') {
    return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'POST' } });
  }

  if (await limitado(request, env, 'contacto')) {
    console.log('contact: límite de envíos');
    const wantsJsonEarly = request.headers.get('Accept')?.includes('application/json');
    return wantsJsonEarly
      ? Response.json({ ok: false, error: 'limite' }, { status: 429, headers: { 'Retry-After': '60' } })
      : new Response('Demasiados envíos. Intenta de nuevo en un minuto.', { status: 429, headers: { 'Retry-After': '60' } });
  }

  // La isla pide JSON. Un envío sin JS (formulario nativo) vuelve a
  // /pasado/cotizar/ con #enviado o #error: la página muestra el aviso con :target,
  // sin JS.
  const wantsJson = request.headers.get('Accept')?.includes('application/json');
  // El formulario de la home (from=home) vuelve a /; el del sitio anterior,
  // a /pasado/cotizar/. Hasta leer el formulario se asume el anterior.
  let fromHome = false;
  const reply = (ok, status) => {
    if (wantsJson) return Response.json({ ok }, { status });
    const page = fromHome ? '/' : '/pasado/cotizar/';
    return Response.redirect(new URL(`${page}${ok ? '#enviado' : '#error'}`, request.url), 303);
  };

  let data;
  try {
    data = await request.formData();
  } catch {
    return reply(false, 400);
  }

  // Al enviar, el navegador convierte cada salto de línea en \r\n (2
  // caracteres) aunque maxlength lo contó como 1: se normaliza antes de medir
  // para no rechazar un mensaje que en el formulario sí cabía.
  const field = (key) => String(data.get(key) ?? '').replace(/\r\n/g, '\n').trim();
  const name = field('name');
  const email = field('email');
  const message = field('message');
  fromHome = field('from') === 'home';
  // La home solo pide nombre, correo y mensaje: sin plan ni clínica.
  const plan = PLAN_LABELS[field('plan')] ?? (fromHome ? '' : 'Por definir');
  // Clínica es opcional. La casilla del aviso de privacidad es obligatoria,
  // salvo en la home, que por ahora no la lleva.
  // Los formularios del sitio anterior (diálogo y /cotizar) envían los mismos campos.
  const company = field('company');
  const privacy = data.has('privacy');

  // Campo trampa: solo un bot lo llena. Se le responde éxito sin enviar nada.
  // Los registros nunca incluyen nombre, correo ni mensaje.
  if (field('website')) {
    console.log('contact: campo trampa lleno, no se envía');
    return reply(true, 200);
  }

  const valid =
    name.length > 0 && name.length <= MAX.name &&
    email.length <= MAX.email && EMAIL_PATTERN.test(email) &&
    company.length <= MAX.company &&
    (privacy || fromHome) &&
    message.length > 0 && message.length <= MAX.message;
  if (!valid) {
    console.log('contact: datos inválidos');
    return reply(false, 400);
  }

  // El lead se guarda primero: si el correo falla, no se pierde el mensaje.
  const leadId = await guardarLead(request, env, { name, email, company, plan, message, fromHome });

  try {
    const raw = buildMessage({ to: env.CONTACT_TO, name, email, company, plan, privacy, fromHome, message });
    const result = await env.CONTACT_EMAIL.send(new EmailMessage(FROM, env.CONTACT_TO, raw));
    console.log('contact: send() aceptado', JSON.stringify(result ?? null));
    if (leadId && env.DB) {
      await env.DB.prepare('UPDATE leads SET correo_enviado = 1 WHERE id = ?1').bind(leadId).run().catch((e) => console.error('contact: marca de correo', e));
    }
    return reply(true, 200);
  } catch (error) {
    console.error('contact: envío fallido', error);
    return reply(false, 502);
  }
}

// El correo llega a Galena (no al visitante): texto plano para quien no ve
// HTML y una versión con la marca. Colores de la paleta (--bone, --silver,
// --ink) ya mezclados, porque los clientes de correo no entienden rgba ni
// variables CSS. Urbanist no se puede cargar en un correo: la pila de
// respaldo es sans-serif del sistema.
const MAIL = {
  bone: '#E4DFD6',
  silver: '#C4C0B9',
  ink: '#141414',
  soft: '#52514E', // --ink-soft sobre hueso
  line: '#C7C3BB', // --hairline sobre hueso
  font: "'Urbanist','Helvetica Neue',Helvetica,Arial,sans-serif",
};

const escapeHtml = (text) =>
  text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function buildHtml({ name, email, company, plan, privacy, fromHome, message }) {
  const { bone, silver, ink, soft, line, font } = MAIL;
  const label = (text) =>
    `<div style="font-size:11px;letter-spacing:0.12em;text-transform:uppercase;color:${soft};padding-bottom:6px;">${text}</div>`;
  const row = (title, valueHtml) =>
    `<tr><td style="padding:20px 0;border-top:1px solid ${line};font-family:${font};">${label(title)}<div style="font-size:17px;line-height:1.5;color:${ink};">${valueHtml}</div></td></tr>`;
  const mailto = `mailto:${escapeHtml(email)}?subject=${encodeURIComponent(fromHome ? 'Re: tu mensaje a Galena' : 'Tu cotización con Galena')}`;
  const firstName = name.split(/\s+/)[0];
  const rows = [
    row('Correo', `<a href="mailto:${escapeHtml(email)}" style="color:${ink};text-decoration:underline;">${escapeHtml(email)}</a>`),
    company ? row('Clínica', escapeHtml(company)) : '',
    plan ? row('Plan', escapeHtml(plan)) : '',
    fromHome ? '' : row('Aviso de privacidad', privacy ? 'Aceptado' : 'No aceptado'),
  ].join('');
  const heading = fromHome ? 'Nuevo mensaje de contacto' : 'Nueva solicitud de cotización';
  const preheader = fromHome
    ? `${escapeHtml(name)} escribió desde la web.`
    : `${escapeHtml(name)} pidió una cotización${company ? ` para ${escapeHtml(company)}` : ''}.`;

  return `<!doctype html>
<html lang="es">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light only">
<title>${heading}</title>
</head>
<body style="margin:0;padding:0;background:${bone};">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;">${preheader}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${bone};">
<tr><td align="center" style="padding:40px 16px 0;">
  <table role="presentation" width="560" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:560px;">
    <tr><td style="padding-bottom:48px;font-family:${font};font-size:20px;font-weight:200;letter-spacing:0.4em;text-transform:uppercase;color:${ink};">Galena</td></tr>
    <tr><td style="padding-bottom:16px;font-family:${font};font-size:11px;letter-spacing:0.12em;text-transform:uppercase;color:${soft};">${heading}</td></tr>
    <tr><td style="padding-bottom:40px;font-family:${font};font-size:36px;font-weight:200;line-height:1.15;letter-spacing:-0.01em;color:${ink};">${escapeHtml(name)}</td></tr>
    <tr><td>
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
        ${rows}
        <tr><td style="padding:20px 0 8px;border-top:1px solid ${line};font-family:${font};">${label('Mensaje')}<div style="font-size:17px;line-height:1.65;color:${ink};white-space:pre-wrap;">${escapeHtml(message).replace(/\n/g, '<br>')}</div></td></tr>
      </table>
    </td></tr>
    <tr><td style="padding:32px 0 56px;">
      <a href="${mailto}" style="display:inline-block;padding:16px 32px;border-radius:999px;background:${ink};color:${bone};font-family:${font};font-size:12px;letter-spacing:0.12em;text-transform:uppercase;text-decoration:none;">Responder a ${escapeHtml(firstName)}</a>
    </td></tr>
  </table>
</td></tr>
<tr><td align="center" style="background:${silver};padding:24px 16px;">
  <table role="presentation" width="560" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:560px;">
    <tr><td style="font-family:${font};font-size:11px;line-height:1.6;letter-spacing:0.12em;text-transform:uppercase;color:${ink};">Enviado desde el formulario de galena.agency. Responde a este correo para contestar directamente.</td></tr>
  </table>
</td></tr>
</table>
</body>
</html>`;
}

function buildMessage({ to, name, email, company, plan, privacy, fromHome, message }) {
  const singleLine = (text) => text.replace(/[\r\n]+/g, ' ');
  const boundary = `galena-${crypto.randomUUID()}`;
  const headers = [
    `From: ${encodeWord('Formulario Galena')} <${FROM}>`,
    `To: <${to}>`,
    `Reply-To: ${encodeWord(singleLine(name))} <${email}>`,
    `Subject: ${encodeWord(`Contacto web: ${singleLine(name)}`)}`,
    `Message-ID: <${crypto.randomUUID()}@galena.agency>`,
    `Date: ${new Date().toUTCString()}`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
  ];
  const lines = [`Nombre: ${name}`, `Correo: ${email}`];
  if (company) lines.push(`Clínica: ${company}`);
  if (plan) lines.push(`Plan: ${plan}`);
  if (!fromHome) lines.push(`Aviso de privacidad: ${privacy ? 'aceptado' : 'no aceptado'}`);
  const text = `${lines.join('\n')}\n\n${message}\n`;
  const html = buildHtml({ name, email, company, plan, privacy, fromHome, message });

  const part = (type, content) =>
    `--${boundary}\r\nContent-Type: ${type}; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${base64(content).replace(/.{76}/g, '$&\r\n')}\r\n`;
  return `${headers.join('\r\n')}\r\n\r\n${part('text/plain', text)}${part('text/html', html)}--${boundary}--\r\n`;
}

// RFC 2047: permite acentos y ñ en encabezados sin romper el formato.
const encodeWord = (text) => `=?UTF-8?B?${base64(text)}?=`;

function base64(text) {
  let binary = '';
  for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte);
  return btoa(binary);
}
