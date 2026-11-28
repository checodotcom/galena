-- Base D1 de Galena. Aplicar con:
--   npx wrangler d1 migrations apply galena --remote
-- Local (para probar con wrangler dev):
--   npx wrangler d1 migrations apply galena --local

-- Mensajes del formulario de contacto (home y sitio anterior).
CREATE TABLE leads (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  creado_en   INTEGER NOT NULL,            -- ms desde epoch (UTC)
  nombre      TEXT NOT NULL,
  correo      TEXT NOT NULL,
  empresa     TEXT,                        -- clínica / empresa, si la dieron
  plan        TEXT,
  mensaje     TEXT NOT NULL,
  origen      TEXT NOT NULL,               -- 'home' | 'pasado'
  pagina      TEXT,                        -- ruta desde la que se envió
  pais        TEXT,                        -- de Cloudflare (request.cf.country)
  ip_hash     TEXT,                        -- SHA-256 con sal; nunca la IP
  correo_enviado INTEGER NOT NULL DEFAULT 0,
  estado      TEXT NOT NULL DEFAULT 'nuevo' -- nuevo | contactado | descartado | cliente
);
CREATE INDEX leads_creado ON leads (creado_en DESC);
CREATE INDEX leads_correo ON leads (correo);
