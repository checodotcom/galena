// Genera la clave de una propuesta: 4 palabras al azar (o una frase tuya).
// La frase se muestra en pantalla (para que se la compartas al cliente) y el
// hash va por la salida estándar, listo para mandarlo a Cloudflare sin
// guardarlo en ningún archivo:
//
//   node scripts/clave.mjs entorno | npx wrangler secret put CLAVE_ENTORNO
//   node scripts/clave.mjs entorno "mi frase propia" | npx wrangler secret put CLAVE_ENTORNO
//
// Las claves se comparan sin acentos ni mayúsculas (ver worker/acceso.js).
import { randomBytes, pbkdf2Sync, randomInt } from 'node:crypto';

const PALABRAS = `alba arbol arena aroma barco bosque brisa bruma cabra calle campo canto cedro cerro cielo cobre coral costa
cueva dedal delta duna eco eje faro feria fibra flor fuego gato golfo grano hielo hierba huerta isla jade jarra lago lana
laurel lazo leche lente libro lino llave lluvia lomo luna lupa madera mapa marea mesa miel monte muelle musgo nube nieve
nogal norte ola olivo onda opalo oro oso palma pan pino plata playa pluma polvo puente puerto queso rama rayo remo rio
roble roca ruta sal selva sendero seda sol sombra surco tabla tarde techo tela tierra tinta tigre trigo uva valle vela
verde viento vino violeta voz yeso zafiro zorro abeto agua aldea ancla angel arco ardilla arroyo aurora azul balsa banco
bahia barro bruja bugambilia cacao cafe cala camino canoa cerezo cesta cima circulo clavel cometa copa cuarzo cuerda
dalia diente durazno encino escala espiga estrella fresa gaviota girasol glaciar granito greda higo hoguera hongo
horizonte humo iris jazmin junco lamina lava lila limon lirio loma lucero maiz mango manto maple mariposa marmol menta
mirlo molino naranja nopal nuez oasis ocaso orilla otono pajaro pampa pastel pera petalo piedra pimienta pizarra planeta
prado quetzal rocio romero rosal rumbo salvia sauce sierra silla sonido tamarindo tejado tomillo topacio tormenta
trebol tulipan umbral vapor vereda vidrio vuelo yunque zarza`.split(/\s+/).filter(Boolean);
const lista = [...new Set(PALABRAS)];

const [slug, propia] = process.argv.slice(2);
if (!slug) {
  console.error('Uso: node scripts/clave.mjs <slug> ["frase propia"]');
  process.exit(1);
}

const frase = propia ?? Array.from({ length: 4 }, () => lista[randomInt(lista.length)]).join(' ');
const normalizada = frase.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const sal = randomBytes(16);
const iteraciones = 100_000; // el máximo que admite WebCrypto en Workers
const hash = pbkdf2Sync(normalizada, sal, iteraciones, 32, 'sha256');

const bits = Math.round(normalizada.split(' ').length * Math.log2(lista.length));
console.error(`\nClave de la propuesta "${slug}":\n\n    ${frase}\n`);
console.error(`(${lista.length} palabras posibles; ≈ ${bits} bits. Compártesela al cliente por un canal distinto al del enlace.)\n`);
process.stdout.write(`pbkdf2$${iteraciones}$${sal.toString('base64')}$${hash.toString('base64')}`);
