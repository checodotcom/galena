// Utilidades compartidas del Worker.

// Límite por IP con un binding de ratelimits (LIMIT_FORM: 1 envío por minuto;
// LIMIT_ACCESO: 5 intentos de clave por minuto). Sin el binding (por ejemplo,
// en una prueba local) no se limita.
export async function limitado(request, env, clave, binding = 'LIMIT_FORM') {
  const limitador = env[binding];
  if (!limitador) return false;
  const ip = request.headers.get('CF-Connecting-IP') ?? 'desconocida';
  try {
    const { success } = await limitador.limit({ key: `${clave}:${ip}` });
    return !success;
  } catch (error) {
    console.error('limite: fallo del limitador', error);
    return false;
  }
}

// Hash con sal de la IP: sirve para detectar abuso sin guardar la IP.
export async function ipHash(request, env) {
  const ip = request.headers.get('CF-Connecting-IP');
  if (!ip) return null;
  const datos = new TextEncoder().encode(`${env.IP_SALT ?? 'galena'}:${ip}`);
  const hash = await crypto.subtle.digest('SHA-256', datos);
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 32);
}
