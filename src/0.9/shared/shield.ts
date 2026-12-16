// Escudo anti-bots "vShield" del CMS que comparten VortexScans y HiveToons.
//
// Cuando se activa, el sitio responde `307` con `Location` a la misma URL y una cookie
// `_1__vShield_v=<hash>`; repitiendo la petición con esa cookie (y el mismo User-Agent)
// entrega la página. La cookie rota cada poco, así que cada respuesta del escudo trae
// una nueva. La app sigue las redirecciones por su cuenta pero sin reenviar la cookie,
// de modo que sin ayuda entra en un bucle hasta "too many HTTP redirects" (y el sitio
// acaba respondiendo 429 por la ráfaga de peticiones).
//
// Desde dic 2026 la cookie lleva `Domain=<sitio>` y la API (api.<sitio>) la exige: sin ella
// responde 403 {"error":"vshield_cookie_required"} sin redirección. La fuente la obtiene
// pidiendo una página del sitio fuera de caché y reintenta (isShieldCookieRequired).
//
// Este módulo guarda esas cookies por host y las añade:
//   - a cada petición a un host propio (interceptRequest de la fuente), y
//   - a la petición propuesta por cada redirección (Application.setRedirectHandler).
import type { Cookie, Request, Response } from "@paperback/types";

import { hostOf, HostPolicy, isOk } from "./net";

// Nombre de las cookies del escudo: `_1__vShield_v` (el número y el sufijo pueden cambiar).
const SHIELD_NAME_RE = /^_\d*_*vShield_[A-Za-z0-9_]*$/i;
// Las mismas cookies dentro de una cabecera Set-Cookie (que puede traer varias unidas por comas).
const SHIELD_SET_COOKIE_RE = /(?:^|[\s,;])(_\d*_*vShield_[A-Za-z0-9_]*)=([^;,\s]*)/gi;
// Valor razonable de la cookie: el sitio usa un hash hex de 64 caracteres.
const VALUE_RE = /^[A-Za-z0-9._~+/=-]{1,512}$/;
// Una cookie del escudo que no se ha renovado en este tiempo se descarta.
const COOKIE_TTL_MS = 30 * 60_000;
// Redirecciones del escudo seguidas para una misma URL antes de cortar el bucle.
const MAX_SHIELD_HOPS = 8;
const HOP_WINDOW_MS = 30_000;

type StoredCookie = { value: string; saved: number };

function isRedirect(status: number): boolean {
    return status >= 300 && status < 400;
}

/** Cabeceras de respuesta sin distinguir mayúsculas, sin pasarlas a minúsculas (los valores de cookie sí las distinguen). */
function rawHeader(response: Response | undefined, name: string): string {
    const headers = response?.headers ?? {};
    const wanted = name.toLowerCase();
    for (const key of Object.keys(headers)) {
        if (key.toLowerCase() === wanted) return String(headers[key] ?? "");
    }
    return "";
}

export class ShieldCookies {
    // dominio de la cookie → nombre → cookie. Una cookie con `Domain=sitio.org` vale también
    // para sus subdominios (la API, p. ej.); sin Domain se guarda bajo el host que la puso.
    private readonly jar = new Map<string, Map<string, StoredCookie>>();
    // URL → saltos del escudo recientes
    private readonly hops = new Map<string, { count: number; first: number }>();

    constructor(private readonly hosts: HostPolicy) {}

    /**
     * Guarda las cookies del escudo de una respuesta de un host propio.
     * Devuelve true si la respuesta traía alguna.
     */
    capture(response: Response | undefined, fallbackUrl?: string): boolean {
        if (!response) return false;
        const url = response.url || fallbackUrl || "";
        if (!this.hosts.isOwn(url)) return false;
        const host = hostOf(url);

        const found: { name: string; value: string; domain: string }[] = [];
        for (const cookie of (response.cookies ?? []) as Cookie[]) {
            if (cookie && typeof cookie.name === "string" && SHIELD_NAME_RE.test(cookie.name)) {
                found.push({ name: cookie.name, value: String(cookie.value ?? ""), domain: String(cookie.domain ?? "") });
            }
        }
        const header = rawHeader(response, "set-cookie");
        if (header) {
            const matches: RegExpExecArray[] = [];
            SHIELD_SET_COOKIE_RE.lastIndex = 0;
            let m: RegExpExecArray | null;
            while ((m = SHIELD_SET_COOKIE_RE.exec(header)) !== null) matches.push(m);
            for (const [i, match] of matches.entries()) {
                // Atributos de esta cookie: hasta la siguiente cookie de la cabecera.
                let attrs = header.slice(match.index + match[0].length, matches[i + 1]?.index ?? header.length);
                const next = /,\s*[^;=\s]+=/.exec(attrs);
                if (next) attrs = attrs.slice(0, next.index);
                const domain = /;\s*domain\s*=\s*([^;,\s]+)/i.exec(attrs)?.[1] ?? "";
                found.push({ name: match[1] ?? "", value: match[2] ?? "", domain });
            }
        }

        let stored = false;
        const now = Date.now();
        for (const { name, value, domain } of found) {
            if (!name) continue;
            const scope = this.scopeFor(host, domain);
            let byName = this.jar.get(scope);
            if (!byName) {
                byName = new Map();
                this.jar.set(scope, byName);
            }
            // Un valor vacío es la forma de borrar la cookie.
            if (!VALUE_RE.test(value)) {
                byName.delete(name);
                continue;
            }
            byName.set(name, { value, saved: now });
            stored = true;
        }
        return stored;
    }

    // Dominio bajo el que se guarda una cookie: el de su atributo Domain si cubre al host que
    // la puso y es propio de la fuente; si no, el propio host.
    private scopeFor(host: string, domain: string): string {
        const d = domain.trim().toLowerCase().replace(/^\./, "").replace(/\.$/, "");
        if (d && (host === d || host.endsWith(`.${d}`)) && this.hosts.isOwn(`https://${d}/`)) return d;
        return host;
    }

    /** true si hay alguna cookie del escudo vigente para el host de `url`. */
    hasCookieFor(url: string): boolean {
        return Object.keys(this.cookiesFor(url)).length > 0;
    }

    /** Cookies del escudo vigentes para el host de `url` (sólo hosts propios). */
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

    /** Añade a la petición las cookies del escudo de su host (como `cookies` y como cabecera Cookie). */
    apply(request: Request): Request {
        const shield = this.cookiesFor(request.url);
        if (Object.keys(shield).length === 0) return request;

        const cookies: Record<string, string> = { ...(request.cookies ?? {}), ...shield };
        const headers: Record<string, string> = {};
        for (const [key, value] of Object.entries(request.headers ?? {})) {
            if (key.toLowerCase() !== "cookie") headers[key] = value;
        }
        headers["cookie"] = Object.entries(cookies)
            .map(([name, value]) => `${name}=${value}`)
            .join("; ");
        request.cookies = cookies;
        request.headers = headers;
        return request;
    }

    /**
     * Para el manejador de redirecciones: guarda la cookie que trae la redirección y
     * dice si hay que seguirla. Corta (false) cuando el escudo devuelve la misma URL
     * demasiadas veces seguidas, para que la petición termine con el 307 en vez de un
     * bucle; fetch de la fuente lo convierte entonces en un error claro.
     */
    onRedirect(proposed: Request, redirected: Response): boolean {
        const fromShield = this.capture(redirected, proposed.url);
        if (!fromShield) return true;

        const key = proposed.url;
        const now = Date.now();
        const entry = this.hops.get(key);
        if (!entry || now - entry.first > HOP_WINDOW_MS) {
            this.hops.set(key, { count: 1, first: now });
        } else {
            entry.count++;
            if (entry.count > MAX_SHIELD_HOPS) {
                this.hops.delete(key);
                return false;
            }
        }
        if (this.hops.size > 200) this.hops.clear();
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
        if ((response.cookies ?? []).some((c) => c && SHIELD_NAME_RE.test(String(c.name ?? "")))) return true;
        return /vShield/i.test(rawHeader(response, "set-cookie"));
    }
}

/** true si la respuesta es el 403 con que la API exige la cookie del escudo (`vshield_cookie_required`). */
export function isShieldCookieRequired(response: Response | undefined, body: string): boolean {
    return response?.status === 403 && /vshield_cookie_required/i.test(body.slice(0, 2000));
}

/** true si el error de la petición es el bucle de redirecciones del sistema. */
export function isRedirectLoopError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error ?? "");
    return /too many (http )?redirects|redirect(ion)? loop|NSURLErrorHTTPTooManyRedirects|-1007\b/i.test(message);
}
