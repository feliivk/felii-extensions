// Escudo anti-bots "vShield" del CMS que comparten VortexScans, HiveToons y NyxScans.
//
// Cuando se activa, el sitio responde `307` con `Location` a la misma URL y una cookie
// `_1__vShield_v=<hash>`; repitiendo la petición con esa cookie entrega la página. La
// cookie rota cada poco, así que cada respuesta del escudo trae la vigente. La app sigue
// las redirecciones por su cuenta pero sin reenviar la cookie, de modo que sin ayuda entra
// en un bucle hasta "too many HTTP redirects" (y el sitio acaba respondiendo 429 por la
// ráfaga de peticiones).
//
// Desde dic 2026 la cookie lleva `Domain=<sitio>` y la API (api.<sitio>) la exige: a una
// petición con `Origin` y sin cookie responde 403 {"error":"vshield_cookie_required"} sin
// redirección. La cookie se obtiene entonces pidiendo al sitio una URL fuera de caché.
//
// Este módulo:
//   - guarda las cookies del escudo por dominio y las añade a cada petición a un host
//     propio (interceptRequest) y a la petición de cada redirección (setRedirectHandler);
//   - nunca las deja salir hacia un host ajeno, aunque la redirección las herede;
//   - hace las peticiones de la fuente con reintentos acotados (`fetch`), de forma que un
//     escudo que no cede termina en un error claro y no en una ráfaga de peticiones.
import type { Cookie, Request, Response } from "@paperback/types";

import { headerOf, hostOf, HostPolicy, HttpStatusError, isOk } from "./net";

// Nombre de las cookies del escudo: `_1__vShield_v` (el número y el sufijo pueden cambiar).
const SHIELD_NAME_RE = /^_\d{0,4}_{0,4}vShield_[A-Za-z0-9_]{0,32}$/i;
// Valor razonable de la cookie: el sitio usa un hash hex de 64 caracteres. Sin `;`, comas,
// espacios ni saltos de línea, que es lo que haría falta para colar otra cabecera.
const VALUE_RE = /^[A-Za-z0-9._~+/=-]{1,512}$/;
// De una cabecera Set-Cookie sólo se mira el principio: la del escudo ocupa ~150 caracteres.
const SET_COOKIE_MAX = 16_384;
// Coma que separa dos cookies en una cabecera Set-Cookie unida (la sigue `nombre=`); la de
// `expires=Wed, 21 Oct 2026` no lo es. Lineal: tras la coma sólo avanza hasta la siguiente.
const COOKIE_SEPARATOR_RE = /,\s*(?=[^\s;,=]+=)/;
// Una cookie del escudo que no se ha renovado en este tiempo se descarta.
const COOKIE_TTL_MS = 30 * 60_000;
// Redirecciones del escudo seguidas para una misma URL antes de cortar. Lo normal es una
// (dos si la cookie rota justo entonces); más es que el escudo no acepta la cookie.
const MAX_SHIELD_HOPS = 3;
const HOP_WINDOW_MS = 30_000;
const HOPS_MAX_URLS = 200;
// Intentos de una petición frenada por el escudo o por un 429.
const MAX_ATTEMPTS = 3;
// Espera máxima (segundos) ante un 429, diga lo que diga Retry-After.
const MAX_RETRY_AFTER_S = 10;
// El aviso de la API es un JSON de ~80 bytes; un cuerpo mayor no lo es.
const COOKIE_REQUIRED_MAX_BYTES = 4096;
// Cabeceras que identifican al sitio: no se envían a hosts ajenos.
const SITE_HEADERS = ["referer", "origin"];

type StoredCookie = { value: string; saved: number };
type FoundCookie = { name: string; value: string; domain: string };

export type ShieldOptions = {
    /** Nombre de la fuente, para los mensajes de error. */
    source: string;
    /**
     * URL ligera del sitio (no de la API) cubierta por el escudo, sin query: se pide con un
     * parámetro único para que no salga de caché y el escudo entregue su cookie.
     */
    primeUrl: string;
};

function isRedirect(status: number): boolean {
    return status >= 300 && status < 400;
}

/** Cabecera de respuesta sin distinguir mayúsculas y sin pasarla a minúsculas (los valores de cookie sí las distinguen). */
function rawHeader(response: Response | undefined, name: string): string {
    const headers = response?.headers ?? {};
    const wanted = name.toLowerCase();
    for (const key of Object.keys(headers)) {
        if (key.toLowerCase() === wanted) return String(headers[key] ?? "");
    }
    return "";
}

/** Cookies del escudo de una cabecera Set-Cookie (que puede traer varias unidas por comas o saltos de línea). */
function shieldCookiesOfHeader(header: string): FoundCookie[] {
    const found: FoundCookie[] = [];
    for (const line of header.slice(0, SET_COOKIE_MAX).split(/[\r\n]+/)) {
        for (const cookie of line.split(COOKIE_SEPARATOR_RE)) {
            const [pair = "", ...attrs] = cookie.split(";");
            const eq = pair.indexOf("=");
            if (eq <= 0) continue;
            const name = pair.slice(0, eq).trim();
            if (!SHIELD_NAME_RE.test(name)) continue;
            let domain = "";
            for (const attr of attrs) {
                const sep = attr.indexOf("=");
                if (sep > 0 && attr.slice(0, sep).trim().toLowerCase() === "domain") domain = attr.slice(sep + 1).trim();
            }
            found.push({ name, value: pair.slice(eq + 1).trim(), domain });
        }
    }
    return found;
}

/**
 * Copia de `headers` con las cabeceras de `set` puestas y las de `drop` quitadas, sin
 * distinguir mayúsculas: una redirección hereda las cabeceras con otra capitalización
 * ("User-Agent") y no deben quedar dos versiones de la misma.
 */
export function withHeaders(
    headers: Record<string, string> | undefined,
    set: Record<string, string>,
    drop: readonly string[] = [],
): Record<string, string> {
    const replaced = new Set([...Object.keys(set), ...drop].map((name) => name.toLowerCase()));
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(headers ?? {})) {
        if (!replaced.has(key.toLowerCase())) out[key] = value;
    }
    return Object.assign(out, set);
}

/**
 * Cabeceras de una petición de la fuente: a un host propio se le envían las del sitio
 * (`site`, p. ej. Referer y Origin); a uno ajeno no se le dice desde qué sitio llega la
 * petición, tampoco cuando es el destino de una redirección que las heredó.
 */
export function siteRequestHeaders(
    request: Request,
    own: boolean,
    site: Record<string, string>,
    common: Record<string, string>,
): Record<string, string> {
    return own
        ? withHeaders(request.headers, { ...site, ...common })
        : withHeaders(request.headers, common, [...SITE_HEADERS, ...Object.keys(site)]);
}

async function pause(seconds: number): Promise<void> {
    try {
        await Application.sleep(seconds);
    } catch {
        // Sin sleep en el runtime se reintenta en seguida.
    }
}

export class ShieldCookies {
    // dominio de la cookie → nombre → cookie. Vale para ese dominio y sus subdominios (la
    // API, p. ej.), que por construcción son siempre hosts propios de la fuente.
    private readonly jar = new Map<string, Map<string, StoredCookie>>();
    // URL → saltos del escudo recientes
    private readonly hops = new Map<string, { count: number; first: number }>();
    // Redirecciones que han pasado por onRedirect: si no sube, la app no usa el manejador.
    private redirectsSeen = 0;
    // Petición en curso para obtener la cookie, compartida por quienes la necesiten a la vez.
    private priming: Promise<void> | undefined;

    constructor(
        private readonly hosts: HostPolicy,
        private readonly options: ShieldOptions,
    ) {}

    /**
     * Guarda las cookies del escudo de una respuesta de un host propio.
     * Devuelve true si la respuesta traía alguna válida.
     */
    capture(response: Response | undefined, fallbackUrl?: string): boolean {
        if (!response) return false;
        const url = response.url || fallbackUrl || "";
        if (!this.hosts.isOwn(url)) return false;
        const host = hostOf(url);

        const found: FoundCookie[] = [];
        const cookies: unknown = response.cookies;
        if (Array.isArray(cookies)) {
            for (const cookie of cookies as Cookie[]) {
                if (cookie && typeof cookie.name === "string" && SHIELD_NAME_RE.test(cookie.name)) {
                    found.push({ name: cookie.name, value: String(cookie.value ?? ""), domain: String(cookie.domain ?? "") });
                }
            }
        }
        found.push(...shieldCookiesOfHeader(rawHeader(response, "set-cookie")));

        let stored = false;
        const now = Date.now();
        for (const { name, value, domain } of found) {
            const scope = this.scopeFor(host, domain);
            if (!scope) continue;
            let byName = this.jar.get(scope);
            if (!byName) {
                byName = new Map();
                this.jar.set(scope, byName);
            }
            // Un valor vacío es la forma de borrar la cookie; uno raro no se guarda.
            if (!VALUE_RE.test(value)) {
                byName.delete(name);
                continue;
            }
            byName.set(name, { value, saved: now });
            stored = true;
        }
        return stored;
    }

    // Dominio bajo el que se guarda una cookie puesta por `host`:
    //   - sin Domain, el propio host;
    //   - con un Domain que cubre al host y es propio de la fuente, ese dominio;
    //   - con un Domain que cubre al host pero no es propio ("org"), el host;
    //   - con un Domain que no cubre al host, ninguno: se ignora, como hace un navegador.
    // A diferencia de un navegador, la guardada bajo un host vale también para sus
    // subdominios: la app no siempre deja distinguir una cookie sin Domain de una con él
    // (response.cookies trae el host en ambos casos) y la API la necesita. No sale del
    // sitio: un subdominio de un host propio también lo es.
    private scopeFor(host: string, domain: string): string {
        const d = domain.trim().toLowerCase().replace(/^\./, "").replace(/\.$/, "");
        if (!d) return host;
        if (host !== d && !host.endsWith(`.${d}`)) return "";
        return this.hosts.isOwn(`https://${d}/`) ? d : host;
    }

    /** true si hay alguna cookie del escudo vigente para el host de `url`. */
    hasCookieFor(url: string): boolean {
        return Object.keys(this.cookiesFor(url)).length > 0;
    }

    /** Cookies del escudo vigentes para el host de `url` (sólo hosts propios, sólo https). */
    cookiesFor(url: string): Record<string, string> {
        const out: Record<string, string> = {};
        if (!this.hosts.isOwn(url)) return out;
        const host = hostOf(url);
        const now = Date.now();
        // De una cookie presente en varios dominios que cubren al host vale la última recibida:
        // el escudo la rota y la más reciente es la que espera.
        const newest = new Map<string, StoredCookie>();
        for (const [scope, byName] of this.jar) {
            if (host !== scope && !host.endsWith(`.${scope}`)) continue;
            for (const [name, cookie] of byName) {
                if (now - cookie.saved > COOKIE_TTL_MS) {
                    byName.delete(name);
                    continue;
                }
                const current = newest.get(name);
                if (!current || cookie.saved >= current.saved) newest.set(name, cookie);
            }
        }
        for (const [name, cookie] of newest) out[name] = cookie.value;
        return out;
    }

    /**
     * Deja en la petición las cookies del escudo que le corresponden (como `cookies` y como
     * cabecera Cookie): las guardadas para su host si es propio, ninguna si es ajeno.
     *
     * Las que la petición ya traiga con nombre del escudo se descartan siempre: en una
     * redirección son las heredadas de la petición anterior, caducadas si el destino es el
     * mismo sitio y ajenas si es otro host. El resto de cookies se conserva.
     */
    apply(request: Request): Request {
        const shield = this.cookiesFor(request.url);
        const cookies = new Map<string, string>();
        let inherited = false;

        const add = (name: string, value: string): void => {
            if (!name) return;
            if (SHIELD_NAME_RE.test(name)) inherited = true;
            else cookies.set(name, value);
        };
        for (const [key, value] of Object.entries(request.headers ?? {})) {
            if (key.toLowerCase() !== "cookie") continue;
            for (const pair of String(value ?? "").split(";")) {
                const eq = pair.indexOf("=");
                if (eq > 0) add(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
            }
        }
        for (const [name, value] of Object.entries(request.cookies ?? {})) add(name, String(value ?? ""));

        const shieldNames = Object.keys(shield);
        if (!inherited && shieldNames.length === 0) return request;
        for (const name of shieldNames) cookies.set(name, shield[name] ?? "");

        const headers = withHeaders(request.headers, {}, ["cookie"]);
        if (cookies.size > 0) {
            headers["cookie"] = [...cookies].map(([name, value]) => `${name}=${value}`).join("; ");
        }
        request.cookies = Object.fromEntries(cookies);
        request.headers = headers;
        return request;
    }

    /**
     * Para el manejador de redirecciones: guarda la cookie que trae la redirección y
     * dice si hay que seguirla. Corta (false) cuando el escudo devuelve la misma URL
     * demasiadas veces seguidas, para que la petición termine con el 307 en vez de un
     * bucle; `fetch` lo convierte entonces en un error claro.
     */
    onRedirect(proposed: Request, redirected: Response): boolean {
        this.redirectsSeen++;
        const fromShield = this.capture(redirected, proposed.url);
        if (!fromShield) return true;

        const key = proposed.url;
        const now = Date.now();
        const entry = this.hops.get(key);
        if (!entry || now - entry.first > HOP_WINDOW_MS) {
            if (this.hops.size >= HOPS_MAX_URLS) this.hops.clear();
            this.hops.set(key, { count: 1, first: now });
            return true;
        }
        entry.count++;
        if (entry.count > MAX_SHIELD_HOPS) {
            this.hops.delete(key);
            return false;
        }
        return true;
    }

    /** Para interceptResponse: guarda cookies y olvida los saltos de una URL que ya respondió bien. */
    onResponse(request: Request, response: Response): void {
        this.capture(response, request.url);
        if (isOk(response?.status ?? 0)) this.hops.delete(request.url);
    }

    /** true si la respuesta es una redirección del escudo que no se siguió. */
    isShieldResponse(response: Response | undefined): boolean {
        if (!response || !isRedirect(response.status)) return false;
        const cookies: unknown = response.cookies;
        if (Array.isArray(cookies) && cookies.some((c) => c && SHIELD_NAME_RE.test(String(c.name ?? "")))) return true;
        return shieldCookiesOfHeader(rawHeader(response, "set-cookie")).length > 0;
    }

    /**
     * GET de la fuente con el escudo resuelto. Devuelve la respuesta final tal cual (también
     * un 4xx/5xx corriente: lo interpreta quien llama) y lanza un error claro cuando el
     * escudo no deja pasar la petición. Como mucho hace MAX_ATTEMPTS intentos, cada uno con
     * MAX_SHIELD_HOPS redirecciones del escudo, más una petición para obtener la cookie.
     */
    async fetch(url: string): Promise<[Response, ArrayBuffer]> {
        const { source } = this.options;
        const own = this.hosts.isOwn(url);
        for (let attempt = 1; ; attempt++) {
            const last = attempt >= MAX_ATTEMPTS;
            const redirectsBefore = this.redirectsSeen;
            let response: Response;
            let data: ArrayBuffer;
            try {
                [response, data] = await Application.scheduleRequest({ url, method: "GET" });
            } catch (error) {
                if (!own || !isRedirectLoopError(error)) throw error;
                // La app siguió las redirecciones sin pasar por el manejador: no hay forma de
                // enviar la cookie y reintentar sólo sumaría peticiones (y un 429).
                if (this.redirectsSeen === redirectsBefore) {
                    throw new Error(
                        `${source}'s anti-bot shield needs redirect handling that this version of the app does not provide; update Paperback and try again: ${url}`,
                    );
                }
                if (last) {
                    throw new Error(`${source}'s anti-bot shield keeps redirecting this request; try again in a moment: ${url}`);
                }
                await pause(attempt);
                continue;
            }
            if (!own) return [response, data];

            // Redirección del escudo cortada por onRedirect: reintento con la cookie nueva.
            if (this.isShieldResponse(response)) {
                this.capture(response, url);
                if (last) {
                    throw new HttpStatusError(
                        response.status,
                        url,
                        `${source}'s anti-bot shield keeps redirecting this request (HTTP ${response.status}); try again in a moment: ${url}`,
                    );
                }
                await pause(attempt);
                continue;
            }

            // La API exige la cookie del escudo pero no la entrega: la pone el sitio, con un
            // Domain que vale también para la API. Sin cookie no tiene sentido reintentar.
            if (isShieldCookieRequired(response, data)) {
                if (!last && (await this.prime(url))) continue;
                throw new HttpStatusError(
                    response.status,
                    url,
                    `${source}'s API requires the site's anti-bot cookie and it could not be obtained; try again in a moment: ${url}`,
                );
            }

            // Límite de peticiones: se espera lo que pida el sitio (con tope) y se reintenta.
            if (response.status === 429 && !last) {
                const retryAfter = parseInt(headerOf(response, "retry-after"), 10);
                await pause(Number.isFinite(retryAfter) ? Math.min(Math.max(retryAfter, 1), MAX_RETRY_AFTER_S) : attempt * 2);
                continue;
            }

            return [response, data];
        }
    }

    // Pide al sitio una URL que no sale de su caché (lleva un parámetro único) para que el
    // escudo responda con su 307 y su cookie; onRedirect la guarda. Las peticiones que la
    // necesitan a la vez comparten una sola. Devuelve true si ya hay cookie para `url`.
    private async prime(url: string): Promise<boolean> {
        if (!this.priming) {
            const { primeUrl } = this.options;
            const run = (async () => {
                try {
                    const unique = `_vs=${Date.now().toString(36)}`;
                    await Application.scheduleRequest({
                        url: `${primeUrl}${primeUrl.includes("?") ? "&" : "?"}${unique}`,
                        method: "GET",
                    });
                } catch {
                    // Quien espera comprueba si hay cookie y da el error si no.
                }
            })();
            this.priming = run;
            void run.then(() => {
                if (this.priming === run) this.priming = undefined;
            });
        }
        await this.priming;
        return this.hasCookieFor(url);
    }
}

/** true si la respuesta es el 403 con que la API exige la cookie del escudo (`vshield_cookie_required`). */
export function isShieldCookieRequired(response: Response | undefined, data: ArrayBuffer): boolean {
    if (response?.status !== 403 || !data || data.byteLength > COOKIE_REQUIRED_MAX_BYTES) return false;
    return /vshield_cookie_required/i.test(Application.arrayBufferToUTF8String(data));
}

/** true si el error de la petición es el bucle de redirecciones del sistema. */
export function isRedirectLoopError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error ?? "");
    return /too many (http )?redirects|redirect(ion)? loop|NSURLErrorHTTPTooManyRedirects|-1007\b/i.test(message.slice(0, 2000));
}
