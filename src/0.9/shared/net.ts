// Utilidades de red compartidas por las fuentes.
//
// El toolchain sólo trata como fuente los directorios que tienen pbconfig.ts y
// main.ts, así que este directorio no genera bundle propio: su código se
// empaqueta dentro del index.js de cada fuente que lo importa.
import type { Response } from "@paperback/types";

/** Base pública del repositorio (GitHub Pages), desde donde la app ya descarga la extensión. */
const PAGES_BASE = "https://feliivk.github.io/felii-extensions/0.9";

/**
 * Portada de respaldo: el icono de la propia fuente, servido desde el repositorio.
 * Así una portada ausente no genera peticiones a un tercero ajeno al sitio.
 * `sourceId` es el nombre del directorio de la fuente (p. ej. "HiveToons").
 */
export function fallbackCover(sourceId: string): string {
    return `${PAGES_BASE}/${sourceId}/static/icon.png`;
}

/**
 * Host (en minúsculas, sin puerto) de una URL absoluta, o "" si no se puede determinar
 * sin ambigüedad. No usa la clase URL del navegador: no está garantizada en el runtime.
 *
 * Sólo se acepta la forma `host[:puerto]` con caracteres de nombre de dominio. Con
 * credenciales, barras invertidas, "%" u otros delimitadores en esa parte cada parser
 * de URL entiende un host distinto, así que no se puede saber a cuál irá la petición.
 *
 * No normaliza: un host numérico sale tal cual, no como la IP que resolvería un parser.
 * Sirve para comparar con nombres de dominio, no para decidir sobre direcciones IP.
 */
export function hostOf(url: unknown): string {
    if (typeof url !== "string") return "";
    const match = /^[a-z][a-z0-9+.-]*:\/\/([a-z0-9._-]+)(?::([0-9]{1,5}))?(?=[/?#]|$)/i.exec(trimUrl(url));
    if (!match) return "";
    if (match[2] !== undefined && Number(match[2]) > 65535) return "";
    return (match[1] ?? "").toLowerCase().replace(/\.$/, "");
}

/** true si `value` es una URL absoluta https con host. */
export function isHttpsUrl(value: unknown): value is string {
    return typeof value === "string" && /^https:\/\//i.test(trimUrl(value)) && hostOf(value) !== "";
}

// Lo que un parser de URL ignora en los extremos: espacios y controles ASCII, nada más.
// A mano y no con una expresión regular, que con una racha larga de espacios en medio
// de la URL tardaría un tiempo cuadrático.
function trimUrl(url: string): string {
    let start = 0;
    let end = url.length;
    while (start < end && url.charCodeAt(start) <= 0x20) start++;
    while (end > start && url.charCodeAt(end - 1) <= 0x20) end--;
    return url.slice(start, end);
}

// Nombre de dominio con al menos dos etiquetas y la última empezando por letra: deja
// fuera las IP en cualquier notación ("10.0.0.1", "0x7f.1") y los nombres de una etiqueta.
const HOSTNAME_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/;
// Los sufijos más habituales de los nombres que sólo existen en la red local de quien
// lee: nunca son el CDN de un sitio.
const LOCAL_NAME_RE = /\.(?:localhost|local|localdomain|lan|internal|home\.arpa)$/;
const LEARNED_MAX = 16;

/**
 * Qué hosts son "propios" de una fuente: el sitio, su API y su CDN de imágenes.
 * Sólo a ellos se les envían las cabeceras del sitio (Referer, Origin, etc.); el
 * resto de hosts recibe la petición sin datos que delaten qué sitio usa el usuario.
 *
 * `domains` son dominios base: coincide el dominio exacto y cualquier subdominio.
 *
 * `stateKey` (opcional) activa los hosts aprendidos: para sitios cuyo CDN vive en un
 * dominio que cambia y exige Referer, la fuente llama a `learn()` con cada URL de
 * imagen que el propio sitio devuelve. Se guardan como mucho 16 hosts en el estado
 * de la extensión para que sigan valiendo tras reiniciar la app. Al llenarse sale el
 * que lleva más tiempo sin verse ni usarse en esta sesión; el orden se guarda cada vez
 * que se aprende un host nuevo. Una sola instancia por `stateKey`.
 */
export class HostPolicy {
    private readonly domains: string[];
    private learned: string[] | undefined;
    private stateUnreadable = false;

    constructor(
        domains: readonly string[],
        private readonly stateKey?: string,
    ) {
        // Un dominio vacío o de una sola etiqueta ("com") haría propio a medio internet.
        this.domains = domains.map((d) => d.toLowerCase()).filter((d) => HOSTNAME_RE.test(d));
    }

    /** true si la URL es https y su host es un dominio propio, un subdominio suyo o un host aprendido. */
    isOwn(url: unknown): boolean {
        if (!isHttpsUrl(url)) return false;
        const host = hostOf(url);
        if (this.isBase(host)) return true;
        if (this.stateKey === undefined) return false;
        const hosts = this.learnedHosts();
        const index = hosts.indexOf(host);
        if (index < 0) return false;
        // Usarlo lo aleja de la salida.
        this.renew(hosts, index);
        return true;
    }

    /** Registra el host de una URL de imagen devuelta por el sitio. No hace nada sin `stateKey`. */
    learn(url: unknown): void {
        if (this.stateKey === undefined || !isHttpsUrl(url)) return;
        const host = hostOf(url);
        if (!this.isLearnable(host)) return;
        const hosts = this.learnedHosts();
        const index = hosts.indexOf(host);
        if (index >= 0) {
            this.renew(hosts, index);
            return;
        }
        hosts.push(host);
        if (hosts.length > LEARNED_MAX) hosts.splice(0, hosts.length - LEARNED_MAX);
        this.save(hosts);
    }

    // Un host visto o usado de nuevo pasa a ser el último en salir. Sólo en memoria, para
    // que no cueste una escritura: el orden se guarda con el próximo host nuevo, así que
    // tras reiniciar la app vale el de la última vez que se aprendió uno.
    private renew(hosts: string[], index: number): void {
        if (index === hosts.length - 1) return;
        const [host] = hosts.splice(index, 1);
        if (host !== undefined) hosts.push(host);
    }

    private save(hosts: string[]): void {
        // Si el estado no se pudo leer, escribir ahora borraría lo que hubiera guardado.
        if (this.stateUnreadable || this.stateKey === undefined) return;
        try {
            Application.setState([...hosts], this.stateKey);
        } catch {
            // Sin persistencia el host sigue valiendo durante esta sesión.
        }
    }

    private isBase(host: string): boolean {
        return this.domains.some((d) => host === d || host.endsWith(`.${d}`));
    }

    private isLearnable(host: string): boolean {
        return (
            HOSTNAME_RE.test(host) &&
            !LOCAL_NAME_RE.test(host) &&
            host !== hostOf(PAGES_BASE) &&
            !this.isBase(host)
        );
    }

    private learnedHosts(): string[] {
        if (this.learned) return this.learned;
        let stored: unknown;
        try {
            stored = this.stateKey === undefined ? undefined : Application.getState(this.stateKey);
        } catch {
            stored = undefined;
            this.stateUnreadable = true;
        }
        // El estado guardado pasa los mismos filtros que learn(): no se confía en él. Se
        // recorre desde el final y sólo hasta reunir los que caben; de un host repetido
        // cuenta la última aparición.
        const hosts: string[] = [];
        if (Array.isArray(stored)) {
            for (let i = stored.length - 1; i >= 0 && hosts.length < LEARNED_MAX; i--) {
                const host: unknown = stored[i];
                if (typeof host === "string" && this.isLearnable(host) && !hosts.includes(host)) hosts.push(host);
            }
        }
        this.learned = hosts.reverse();
        return this.learned;
    }
}

/** Valor de una cabecera de respuesta, sin distinguir mayúsculas; en minúsculas y recortado. "" si falta. */
export function headerOf(response: Response, name: string): string {
    const headers = response?.headers ?? {};
    const wanted = name.toLowerCase();
    for (const key of Object.keys(headers)) {
        if (key.toLowerCase() === wanted) return String(headers[key] ?? "").trim().toLowerCase();
    }
    return "";
}

/** true para un estado HTTP 2xx. */
export function isOk(status: number): boolean {
    return status >= 200 && status < 300;
}

/**
 * URL con los espacios, tildes y signos codificados. Lo que ya venga codificado ("012%20(1).webp")
 * se deja igual: codificarlo otra vez daría %2520 y el servidor respondería 404.
 */
export function encodeUrl(url: string): string {
    try {
        return encodeURI(url).replace(/%25([0-9A-F]{2})/gi, "%$1");
    } catch {
        return url; // texto que no se puede codificar: que falle esa imagen y no la lista entera
    }
}

/**
 * Respuesta HTTP no 2xx. Las fuentes la lanzan en lugar de analizar el cuerpo de
 * una página de error como si fuera contenido (ficha falsa, lista de capítulos vacía).
 */
export class HttpStatusError extends Error {
    readonly status: number;
    readonly url: string;

    constructor(status: number, url: string, message?: string) {
        super(message ?? `HTTP ${status}: ${url}`);
        this.name = "HttpStatusError";
        this.status = status;
        this.url = url;
    }
}

// Marcadores que sólo trae la página de desafío; se buscan en todo el cuerpo porque una
// página de desafío personalizada los deja al final. El script de detección que Cloudflare
// inyecta en las páginas normales (/cdn-cgi/challenge-platform/scripts/jsd/) no cuenta:
// también va en las páginas de error corrientes del sitio. Tampoco un widget de Turnstile
// (cf-turnstile): es parte de formularios del propio sitio, no un desafío de Cloudflare.
const CHALLENGE_BODY_RE = /_cf_chl_opt|\/challenge-platform\/h\/[a-z0-9]+\/orchestrate\b/i;
// Título de la página de desafío estándar; como texto suelto ("just a moment") aparece
// también en avisos de mantenimiento o de límite de peticiones.
const CHALLENGE_TITLE_RE = /<title>\s*Just a moment/i;
const HEAD_CHARS = 20_000;

/**
 * ¿Es la respuesta un desafío de Cloudflare que el usuario puede resolver en el WebView?
 *
 * - La cabecera `cf-mitigated: challenge` es la señal oficial y basta por sí sola.
 * - Sin ella, sólo cuenta un 403/503/429 cuyo cuerpo trae los marcadores del desafío.
 *
 * Un 403/503 cualquiera que pasa por Cloudflare (`server: cloudflare`) NO es un desafío:
 * tratarlo así manda al usuario a resolver algo que no existe y oculta el error real.
 *
 * `extraMarkers` añade marcadores propios del sitio; se buscan al principio del cuerpo.
 * Quien llama debe comprobar antes que la petición iba a un host propio.
 */
export function isCloudflareChallenge(response: Response, body?: string, extraMarkers?: RegExp): boolean {
    if (headerOf(response, "cf-mitigated") === "challenge") return true;
    const status = response?.status;
    if (status !== 403 && status !== 503 && status !== 429) return false;
    if (typeof body !== "string" || body === "") return false;
    if (CHALLENGE_BODY_RE.test(body)) return true;
    const head = body.slice(0, HEAD_CHARS);
    // search() no usa lastIndex: un marcador con el flag g no arrastra estado entre llamadas.
    return CHALLENGE_TITLE_RE.test(head) || (extraMarkers !== undefined && head.search(extraMarkers) >= 0);
}
