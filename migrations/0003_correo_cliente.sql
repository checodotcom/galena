-- Si la copia de la constancia llegó al cliente (Resend). 0 = no se envió o falló.
ALTER TABLE aceptaciones ADD COLUMN correo_cliente INTEGER NOT NULL DEFAULT 0;
