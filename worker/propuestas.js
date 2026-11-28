// Propuestas web: vigencia, aceptación con firma electrónica simple y PDF
// firmado. Cada propuesta vive como página estática en public/propuesta/<slug>/
// y su PDF en public/propuesta/<slug>/assets/. Aquí solo va lo que el Worker
// necesita saber de cada una.
//
// Rutas:
//   (estado y aceptar exigen la cookie de acceso de worker/acceso.js)
//   GET  /api/propuesta/<slug>              estado (vigente, vencida, aceptada)
//   POST /api/propuesta/<slug>/aceptar      registra la aceptación y genera el PDF
//   GET  /api/propuesta/<slug>/firmada?t=…  descarga el PDF firmado (con el token)
//
// Datos:
//   D1 (binding DB), tabla aceptaciones: una fila por propuesta aceptada
//     (migrations/0002_aceptaciones.sql; slug único)
//   KV (binding PROPUESTAS), firmada:<slug>: bytes del PDF firmado
// Para reabrir una propuesta (por ejemplo, si se aceptó por error):
//   npx wrangler d1 execute galena --remote --command "DELETE FROM aceptaciones WHERE slug = '<slug>'"
//   npx wrangler kv key delete --binding PROPUESTAS --remote "firmada:<slug>"
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';
import { EmailMessage } from 'cloudflare:email';
import { limitado, ipHash } from './utils.js';
import { tieneAcceso } from './acceso.js';

export const PROPUESTAS = {
  entorno: {
    cliente: 'Entorno Arquitectura de Paisaje',
    titulo: 'Propuesta de sitio web a la medida',
    total: '$16,440.00 MXN más IVA',
    // Último día en que se puede aceptar (vence a las 23:59, hora de CDMX).
    validaHasta: '2026-12-12',
    pdf: '/propuesta/entorno/assets/entorno-propuesta-sitio-web.pdf',
    archivo: 'Entorno-Propuesta-Firmada.pdf',
  },
};

const TZ = 'America/Mexico_City';
const FROM = 'propuestas@galena.agency';
// Resend envía desde un subdominio propio (mail.galena.agency): así sus registros
// DNS no chocan con los de Email Routing en la raíz. Debe estar verificado en Resend.
const FROM_CLIENTE = 'propuestas@mail.galena.agency';
// Los clientes responden a la dirección pública de Galena, no a la personal (CONTACT_TO).
const RESPONDER_A = 'hola@galena.agency';
const MAX = { nombre: 120, cargo: 120, empresa: 160, correo: 200, firma: 400_000 };
const EMAIL_PATTERN = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/;

// CDMX no tiene horario de verano desde 2022: siempre UTC-6.
const venceEn = (p) => Date.parse(`${p.validaHasta}T23:59:59.999-06:00`);
const fechaLarga = (ms) => new Intl.DateTimeFormat('es-MX', { timeZone: TZ, dateStyle: 'long' }).format(ms);
const fechaHora = (ms) =>
  new Intl.DateTimeFormat('es-MX', { timeZone: TZ, dateStyle: 'long', timeStyle: 'short' }).format(ms) + ' (hora de CDMX)';
const vigenciaTexto = (p) => fechaLarga(Date.parse(`${p.validaHasta}T12:00:00-06:00`));

const json = (data, status = 200) =>
  Response.json(data, { status, headers: { 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' } });

export async function handlePropuesta(request, env) {
  const { pathname, searchParams } = new URL(request.url);
  const [, , , slug, accion = ''] = pathname.replace(/\/$/, '').split('/');
  const p = PROPUESTAS[slug];
  if (!p) return json({ ok: false, error: 'no-existe' }, 404);
  if (!env.PROPUESTAS || !env.DB) {
    console.error('propuesta: faltan los bindings KV PROPUESTAS o D1 DB');
    return json({ ok: false, error: 'config' }, 500);
  }

  // Estado y aceptación exigen haber entrado con la clave; la descarga del PDF
  // firmado va con su propio token.
  if (accion !== 'firmada' && !(await tieneAcceso(request, env, slug))) return json({ ok: false, error: 'acceso' }, 401);

  if (accion === '' && request.method === 'GET') return estado(slug, p, env);
  if (accion === 'aceptar' && request.method === 'POST') return aceptar(request, slug, p, env);
  if (accion === 'firmada' && request.method === 'GET') return descargar(slug, p, env, searchParams.get('t'));
  return json({ ok: false, error: 'metodo' }, 405);
}

async function estado(slug, p, env) {
  const fila = await env.DB.prepare('SELECT aceptada_en FROM aceptaciones WHERE slug = ?').bind(slug).first();
  return json({
    ok: true,
    validaHasta: p.validaHasta,
    vigenciaTexto: vigenciaTexto(p),
    vigente: Date.now() <= venceEn(p),
    aceptada: Boolean(fila),
    aceptadaTexto: fila ? fechaHora(fila.aceptada_en) : null,
  });
}

async function descargar(slug, p, env, token) {
  const fila = await env.DB.prepare('SELECT token FROM aceptaciones WHERE slug = ?').bind(slug).first();
  if (!fila || !token || token !== fila.token) return json({ ok: false, error: 'no-autorizado' }, 403);
  const pdf = await env.PROPUESTAS.get(`firmada:${slug}`, 'arrayBuffer');
  if (!pdf) return json({ ok: false, error: 'no-existe' }, 404);
  return new Response(pdf, {
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${p.archivo}"`,
      'Cache-Control': 'private, no-store',
      'X-Robots-Tag': 'noindex',
    },
  });
}

async function aceptar(request, slug, p, env) {
  if (await limitado(request, env, 'aceptar')) return json({ ok: false, error: 'limite' }, 429);
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, error: 'datos' }, 400);
  }
  const campo = (k) => String(body?.[k] ?? '').replace(/\s+/g, ' ').trim();
  const nombre = campo('nombre');
  const cargo = campo('cargo');
  const empresa = campo('empresa');
  const correo = campo('correo');
  const firma = String(body?.firma ?? '');

  // Campo trampa: solo un bot lo llena.
  if (campo('website')) return json({ ok: false, error: 'datos' }, 400);

  const valido =
    nombre.length >= 3 && nombre.length <= MAX.nombre &&
    cargo.length <= MAX.cargo &&
    empresa.length > 0 && empresa.length <= MAX.empresa &&
    correo.length <= MAX.correo && EMAIL_PATTERN.test(correo) &&
    body?.acepto === true &&
    firma.length <= MAX.firma &&
    (firma === '' || firma.startsWith('data:image/png;base64,'));
  if (!valido) return json({ ok: false, error: 'datos' }, 400);

  const ahora = Date.now();
  if (ahora > venceEn(p)) return json({ ok: false, error: 'vencida', vigenciaTexto: vigenciaTexto(p) }, 410);
  if (await env.DB.prepare('SELECT 1 FROM aceptaciones WHERE slug = ?').bind(slug).first()) {
    return json({ ok: false, error: 'ya-aceptada' }, 409);
  }

  // El documento aceptado es el PDF publicado: su huella queda en la constancia.
  const original = await env.ASSETS.fetch(new Request(new URL(p.pdf, request.url)));
  if (!original.ok) {
    console.error('propuesta: no se encontró el PDF', p.pdf, original.status);
    return json({ ok: false, error: 'config' }, 500);
  }
  const bytesOriginal = new Uint8Array(await original.arrayBuffer());
  const huellaOriginal = await sha256(bytesOriginal);

  const registro = {
    slug,
    id: crypto.randomUUID(),
    token: crypto.randomUUID(),
    fecha: ahora,
    nombre,
    cargo,
    empresa,
    correo,
    firmaDibujada: firma !== '',
    ip: request.headers.get('CF-Connecting-IP') ?? 'desconocida',
    navegador: (request.headers.get('User-Agent') ?? 'desconocido').slice(0, 300),
    validaHasta: p.validaHasta,
    huellaOriginal,
  };

  let bytesFirmado;
  try {
    bytesFirmado = await firmarPdf(bytesOriginal, p, registro, firma, await cargarRecursos(env, request.url));
  } catch (error) {
    console.error('propuesta: no se pudo generar el PDF', error);
    return json({ ok: false, error: 'pdf' }, 500);
  }
  registro.huellaFirmado = await sha256(bytesFirmado);

  // slug es único en la tabla: si dos aceptaciones llegan a la vez, solo una entra.
  try {
    await env.DB.prepare(
      `INSERT INTO aceptaciones (id, slug, aceptada_en, nombre, cargo, empresa, correo, firma_dibujada,
         valida_hasta, huella_original, huella_firmado, token, ip_hash, navegador)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        registro.id, slug, ahora, nombre, cargo, empresa, correo, registro.firmaDibujada ? 1 : 0,
        p.validaHasta, huellaOriginal, registro.huellaFirmado, registro.token,
        await ipHash(request, env), registro.navegador,
      )
      .run();
  } catch (error) {
    if (/UNIQUE/i.test(String(error?.message))) return json({ ok: false, error: 'ya-aceptada' }, 409);
    console.error('propuesta: no se pudo guardar la aceptación', error);
    return json({ ok: false, error: 'config' }, 500);
  }

  try {
    await env.PROPUESTAS.put(`firmada:${slug}`, bytesFirmado);
  } catch (error) {
    // Sin PDF guardado la aceptación quedaría a medias: se deshace para poder reintentar.
    console.error('propuesta: no se pudo guardar el PDF firmado', error);
    await env.DB.prepare('DELETE FROM aceptaciones WHERE id = ?').bind(registro.id).run().catch(() => {});
    return json({ ok: false, error: 'pdf' }, 500);
  }
  console.log('propuesta: aceptada', slug, registro.id);

  // Copia a Galena por Email Routing (destino verificado) y, si hay clave de
  // Resend, también al cliente. Si el correo falla, la aceptación ya quedó.
  // Primero el cliente: si su copia falla, el correo interno lo avisa en el asunto.
  let clienteOk = false;
  let motivo = 'Resend no está configurado';
  if (env.RESEND_API_KEY) {
    try {
      await enviarACliente(env, p, registro, bytesFirmado);
      clienteOk = true;
    } catch (error) {
      motivo = String(error?.message || error).slice(0, 200);
      console.error('propuesta: correo al cliente fallido', error);
    }
  }
  if (clienteOk) {
    await env.DB.prepare('UPDATE aceptaciones SET correo_cliente = 1 WHERE id = ?').bind(registro.id).run().catch(() => {});
  }
  try {
    await enviarAGalena(env, p, registro, bytesFirmado, clienteOk ? null : motivo);
    await env.DB.prepare('UPDATE aceptaciones SET correo_enviado = 1 WHERE id = ?').bind(registro.id).run().catch(() => {});
  } catch (error) {
    console.error('propuesta: correo a Galena fallido', error);
  }

  return json({
    ok: true,
    aceptadaTexto: fechaHora(ahora),
    descarga: `/api/propuesta/${slug}/firmada?t=${registro.token}`,
    huella: registro.huellaFirmado,
    correoCliente: clienteOk,
  });
}

/* ---------- PDF ---------- */

const C = {
  bone: rgb(228 / 255, 223 / 255, 214 / 255),
  ink: rgb(20 / 255, 20 / 255, 20 / 255),
  soft: rgb(82 / 255, 81 / 255, 78 / 255),
  line: rgb(199 / 255, 195 / 255, 187 / 255),
};

// Las fuentes estándar del PDF solo cubren WinAnsi (latín con acentos y ñ).
// Lo demás se reemplaza para que el PDF siempre se genere.
const WINANSI_EXTRA = '€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ';
const seguro = (texto) =>
  [...String(texto).normalize('NFC')]
    .map((c) => {
      const n = c.codePointAt(0);
      return (n >= 32 && n <= 126) || (n >= 160 && n <= 255) || WINANSI_EXTRA.includes(c) ? c : '?';
    })
    .join('');

function envolver(texto, fuente, tam, ancho, sep = 0) {
  const medir = (t) => fuente.widthOfTextAtSize(t, tam) + sep * [...t].length;
  const lineas = [];
  let actual = '';
  for (const palabra of seguro(texto).split(' ')) {
    const prueba = actual ? `${actual} ${palabra}` : palabra;
    if (medir(prueba) <= ancho || !actual) actual = prueba;
    else {
      lineas.push(actual);
      actual = palabra;
    }
  }
  if (actual) lineas.push(actual);
  // Palabras sin espacios más anchas que la caja (huellas, user agents): se cortan.
  return lineas.flatMap((l) => {
    if (medir(l) <= ancho) return [l];
    const partes = [];
    let trozo = '';
    for (const c of l) {
      if (medir(trozo + c) > ancho) {
        partes.push(trozo);
        trozo = c;
      } else trozo += c;
    }
    return [...partes, trozo];
  });
}

// Tipografía y logotipo del sitio, leídos de los archivos publicados. Las fuentes van en
// TTF (public/fonts/pdf/, las mismas Urbanist 200 y 400 del sitio) y se incrustan completas:
// pdf-lib solo puede subsetear con fontkit, y esa etapa se cuelga en el runtime de Workers. Si algo falla,
// la constancia se genera igual (Helvetica y la palabra GALENA): nunca se pierde una firma.
async function cargarRecursos(env, base) {
  const leer = async (ruta, texto = false) => {
    try {
      const res = await env.ASSETS.fetch(new Request(new URL(ruta, base)));
      if (!res.ok) throw new Error(`estado ${res.status}`);
      return texto ? await res.text() : new Uint8Array(await res.arrayBuffer());
    } catch (error) {
      console.error('propuesta: no se pudo leer', ruta, error);
      return null;
    }
  };
  const [f200, f400, svg] = await Promise.all([
    leer('/fonts/pdf/urbanist-200.ttf'),
    leer('/fonts/pdf/urbanist-400.ttf'),
    leer('/galena-logo-negro.svg', true),
  ]);
  // El logotipo tiene un trazo por letra: se dibujan todos.
  const caja = svg?.match(/viewBox="([^"]+)"/);
  const trazos = svg ? [...svg.matchAll(/<path[^>]*\sd="([^"]+)"/g)].map((m) => m[1]) : [];
  return { f200, f400, logo: caja && trazos.length ? { viewBox: caja[1].trim().split(/\s+/).map(Number), trazos } : null };
}

async function firmarPdf(bytesOriginal, p, r, firma, recursos = {}) {
  const doc = await PDFDocument.load(bytesOriginal);
  let fuente; // Urbanist 400: cuerpo y etiquetas
  let ligera; // Urbanist 200: titulares
  try {
    if (!recursos.f200 || !recursos.f400) throw new Error('faltan las fuentes');
    doc.registerFontkit(fontkit);
    [ligera, fuente] = await Promise.all([
      doc.embedFont(recursos.f200, { subset: false }),
      doc.embedFont(recursos.f400, { subset: false }),
    ]);
  } catch (error) {
    console.error('propuesta: sin Urbanist, se usa Helvetica', error);
    fuente = await doc.embedFont(StandardFonts.Helvetica);
    ligera = fuente;
  }

  // Misma anchura que la propuesta para que el PDF se lea como un solo documento.
  const ancho = doc.getPage(0).getWidth();
  const alto = 1240;
  const page = doc.addPage([ancho, alto]);
  const m = 72;
  const util = ancho - m * 2;
  page.drawRectangle({ x: 0, y: 0, width: ancho, height: alto, color: C.bone });

  let y = alto - m;
  const texto = (t, x, yy, { f = fuente, s = 14, c = C.ink } = {}) => page.drawText(seguro(t), { x, y: yy, size: s, font: f, color: c });
  // Texto letra por letra con espaciado (em), como el letter-spacing del sitio.
  const espaciado = (t, x, yy, s, em, c = C.ink, f = fuente) => {
    let cx = x;
    for (const ch of seguro(t)) {
      page.drawText(ch, { x: cx, y: yy, size: s, font: f, color: c });
      cx += f.widthOfTextAtSize(ch, s) + em * s;
    }
  };
  const anchoEsp = (t, s, em, f = fuente) => [...seguro(t)].reduce((w, ch) => w + f.widthOfTextAtSize(ch, s) + em * s, -em * s);
  const linea = (yy) => page.drawLine({ start: { x: m, y: yy }, end: { x: ancho - m, y: yy }, thickness: 0.75, color: C.line });

  // Logotipo del sitio como vector (nunca recoloreado ni deformado); sin él, la palabra.
  const logoAncho = 150;
  let logoAlto = 20;
  if (recursos.logo) {
    const [minX, minY, w, h] = recursos.logo.viewBox;
    const e = logoAncho / w;
    logoAlto = h * e;
    for (const d of recursos.logo.trazos) page.drawSvgPath(d, { x: m - minX * e, y: y + minY * e, scale: e, color: C.ink, borderWidth: 0 });
  } else {
    espaciado('GALENA', m, y - 18, 20, 0.45);
  }
  const sub = 'CONSTANCIA DE ACEPTACIÓN';
  espaciado(sub, ancho - m - anchoEsp(sub, 9, 0.12), y - logoAlto / 2 - 3, 9, 0.12, C.soft);
  y -= 120;
  for (const l of envolver(p.cliente, ligera, 44, util, -0.44)) {
    espaciado(l, m, y, 44, -0.01, C.ink, ligera);
    y -= 48;
  }
  texto(p.titulo, m, y - 4, { s: 18, c: C.soft });
  y -= 56;

  const filas = [
    ['Total', p.total],
    ['Vigencia de la propuesta', `Hasta el ${vigenciaTexto(p)}`],
    ['Aceptada por', [r.nombre, r.cargo, r.empresa].filter(Boolean).join(' · ')],
    ['Correo', r.correo],
    ['Fecha y hora', fechaHora(r.fecha)],
    ['Dirección IP', r.ip],
    ['Navegador', r.navegador],
    ['Huella SHA-256 del documento aceptado', r.huellaOriginal],
    ['Folio de aceptación', r.id],
  ];
  const colEtiqueta = 250;
  for (const [etiqueta, valor] of filas) {
    linea(y);
    y -= 26;
    const lineasValor = envolver(valor, fuente, 13, util - colEtiqueta);
    const lineasEtiqueta = envolver(etiqueta.toUpperCase(), fuente, 9, colEtiqueta - 24, 1.08);
    lineasEtiqueta.forEach((l, i) => espaciado(l, m, y - i * 13 + 2, 9, 0.12, C.soft));
    lineasValor.forEach((l, i) => texto(l, m + colEtiqueta, y - i * 18, { s: 13 }));
    y -= Math.max(lineasValor.length * 18, lineasEtiqueta.length * 13) + 12;
  }
  linea(y);

  // Firma
  y -= 44;
  espaciado('FIRMA', m, y, 9, 0.12, C.soft);
  const cajaAlto = 150;
  const cajaAncho = 440;
  const base = y - 24 - cajaAlto;
  if (firma) {
    const png = await doc.embedPng(Uint8Array.from(atob(firma.split(',')[1]), (c) => c.charCodeAt(0)));
    const escala = Math.min(cajaAncho / png.width, cajaAlto / png.height);
    page.drawImage(png, { x: m, y: base + 6, width: png.width * escala, height: png.height * escala });
  } else {
    texto(r.nombre, m, base + 30, { f: ligera, s: 44 });
  }
  page.drawLine({ start: { x: m, y: base }, end: { x: m + cajaAncho, y: base }, thickness: 1, color: C.ink });
  texto(r.nombre, m, base - 22, { s: 13 });
  texto(r.firmaDibujada ? 'Firma dibujada en pantalla' : 'Firma con nombre escrito', m, base - 40, { s: 10, c: C.soft });

  // Nota final
  let yn = 128;
  const nota =
    'Esta constancia forma parte del documento y registra la aceptación electrónica de la propuesta que la antecede. ' +
    'El firmante escribió sus datos, marcó la casilla de aceptación y firmó en la propuesta publicada en galena.agency. ' +
    'La huella SHA-256 identifica el contenido exacto que se aceptó: cualquier cambio posterior al documento produce una huella distinta. ' +
    'Galena conserva una copia de este archivo y del registro de aceptación.';
  linea(yn + 26);
  for (const l of envolver(nota, fuente, 10.5, util)) {
    texto(l, m, yn, { s: 10.5, c: C.soft });
    yn -= 16;
  }
  texto('galena.agency', m, 48, { s: 10, c: C.soft });
  texto(`Folio ${r.id}`, ancho - m - fuente.widthOfTextAtSize(`Folio ${r.id}`, 10), 48, { s: 10, c: C.soft });

  doc.setTitle(seguro(`${p.cliente} · ${p.titulo} (firmada)`));
  doc.setSubject(seguro(`Aceptada por ${r.nombre} el ${fechaHora(r.fecha)}`));
  doc.setAuthor('Galena');
  doc.setProducer('galena.agency');
  doc.setCreator('galena.agency');
  doc.setKeywords([r.id, r.huellaOriginal]);
  doc.setModificationDate(new Date(r.fecha));
  return doc.save();
}

/* ---------- Correo ---------- */

async function sha256(bytes) {
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function base64Bytes(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}
const base64Texto = (t) => base64Bytes(new TextEncoder().encode(t));
const encodeWord = (t) => `=?UTF-8?B?${base64Texto(t)}?=`;
const una = (t) => String(t).replace(/[\r\n]+/g, ' ');

function resumen(p, r, fallo) {
  return [
    ...(fallo ? [`⚠ NO SE ENVIÓ LA COPIA AL CLIENTE (${r.correo}). Motivo: ${fallo}.`, 'Avísale tú con el PDF adjunto.', ''] : []),
    `${p.cliente} aceptó la propuesta "${p.titulo}".`,
    '',
    `Aceptada por: ${[r.nombre, r.cargo, r.empresa].filter(Boolean).join(' · ')}`,
    `Correo: ${r.correo}`,
    `Fecha: ${fechaHora(r.fecha)}`,
    `Total: ${p.total}`,
    `Vigencia: hasta el ${vigenciaTexto(p)}`,
    `IP: ${r.ip}`,
    `Folio: ${r.id}`,
    `Huella del documento aceptado: ${r.huellaOriginal}`,
    `Huella del PDF firmado: ${r.huellaFirmado}`,
    '',
    'El PDF firmado va adjunto.',
  ].join('\n');
}

async function enviarAGalena(env, p, r, pdf, fallo = null) {
  const boundary = `galena-${crypto.randomUUID()}`;
  const headers = [
    `From: ${encodeWord('Propuestas Galena')} <${FROM}>`,
    `To: <${env.CONTACT_TO}>`,
    `Reply-To: ${encodeWord(una(r.nombre))} <${r.correo}>`,
    `Subject: ${encodeWord(`${fallo ? '⚠ ' : ''}Propuesta aceptada: ${p.cliente}${fallo ? ' (sin copia al cliente)' : ''}`)}`,
    `Message-ID: <${crypto.randomUUID()}@galena.agency>`,
    `Date: ${new Date().toUTCString()}`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
  ];
  const wrap = (b64) => b64.replace(/.{76}/g, '$&\r\n');
  const raw =
    `${headers.join('\r\n')}\r\n\r\n` +
    `--${boundary}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${wrap(base64Texto(resumen(p, r, fallo)))}\r\n` +
    `--${boundary}\r\nContent-Type: application/pdf; name="${p.archivo}"\r\nContent-Disposition: attachment; filename="${p.archivo}"\r\nContent-Transfer-Encoding: base64\r\n\r\n${wrap(base64Bytes(pdf))}\r\n` +
    `--${boundary}--\r\n`;
  await env.CONTACT_EMAIL.send(new EmailMessage(FROM, env.CONTACT_TO, raw));
}

async function enviarACliente(env, p, r, pdf) {
  const nombre = r.nombre.split(' ')[0];
  const texto =
    `Hola, ${nombre}:\n\n` +
    `Gracias por aceptar la propuesta "${p.titulo}". Adjunto va el PDF firmado, con la constancia de aceptación en la última página.\n\n` +
    `Folio: ${r.id}\nFecha: ${fechaHora(r.fecha)}\n\n` +
    'En breve me pondré en contacto contigo para revisar el método de pago del anticipo y los materiales que necesitaremos que compartas.\n\n' +
    'Sergio Herrasti\nGalena · galena.agency';
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: `Galena <${FROM_CLIENTE}>`,
      to: [r.correo],
      reply_to: RESPONDER_A,
      subject: `Propuesta aceptada · ${p.cliente}`,
      text: texto,
      attachments: [{ filename: p.archivo, content: base64Bytes(pdf) }],
    }),
  });
  if (!res.ok) throw new Error(`Resend ${res.status}: ${await res.text()}`);
}
