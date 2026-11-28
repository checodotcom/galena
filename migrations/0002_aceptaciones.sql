-- Aceptaciones de propuestas (antes vivían en KV, clave aceptada:<slug>).
-- slug es único: una propuesta solo se puede aceptar una vez, aunque lleguen
-- dos envíos a la vez. La IP completa no se guarda aquí (solo su hash); queda
-- únicamente en la constancia del PDF firmado. El PDF firmado vive en KV.
CREATE TABLE aceptaciones (
  id              TEXT PRIMARY KEY,
  slug            TEXT NOT NULL UNIQUE,
  aceptada_en     INTEGER NOT NULL,          -- milisegundos desde 1970
  nombre          TEXT NOT NULL,
  cargo           TEXT NOT NULL DEFAULT '',
  empresa         TEXT NOT NULL,
  correo          TEXT NOT NULL,
  firma_dibujada  INTEGER NOT NULL DEFAULT 0,
  valida_hasta    TEXT NOT NULL,             -- AAAA-MM-DD, vigencia de la propuesta aceptada
  huella_original TEXT NOT NULL,             -- SHA-256 del PDF que se aceptó
  huella_firmado  TEXT NOT NULL,             -- SHA-256 del PDF con la constancia
  token           TEXT NOT NULL,             -- permite descargar el PDF firmado
  ip_hash         TEXT,
  navegador       TEXT,
  correo_enviado  INTEGER NOT NULL DEFAULT 0 -- 1 si la copia a Galena salió
);
