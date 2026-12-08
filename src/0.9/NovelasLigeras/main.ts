import {
    BasicRateLimiter,
    Chapter,
    ChapterDetails,
    ChapterProviding,
    CloudflareBypassRequestProviding,
    CloudflareError,
    ContentRating,
    Cookie,
    CookieStorageInterceptor,
    DiscoverSection,
    DiscoverSectionItem,
    DiscoverSectionProviding,
    DiscoverSectionType,
    Extension,
    Form,
    MangaProviding,
    Metadata,
    PagedResults,
    PaperbackInterceptor,
    Request,
    Response,
    SearchQuery,
    SearchResultItem,
    SearchResultsProviding,
    Section,
    SettingsFormProviding,
    SourceManga,
    Tag,
    TagSection,
    ToggleRow,
} from "@paperback/types";
import * as cheerio from "cheerio";

const WEB_URL = "https://novelasligeras.net";
const BASE_PATH = `${WEB_URL}/index.php`;
const FALLBACK_COVER = "https://placehold.co/400x600.png?text=Sin+Portada";

const PAGE_CACHE_TTL = 300_000; // 5 min — las fichas con cientos de partes pesan ~300 KB
const PAGE_CACHE_MAX = 8;
const HOME_CACHE_TTL = 600_000; // 10 min
const MAX_TAGS = 40;
const COOKIE_STATE_KEY = "cookie_store_cookies";

// Categorías de WooCommerce (géneros): /index.php/categoria-novela/{slug}/
const GENRES: Tag[] = [
    { id: "novelas-ligeras-de-accion", title: "Acción" },
    { id: "novelas-ligeras-de-aventura", title: "Aventura" },
    { id: "novelas-ligeras-de-artes-marciales", title: "Artes marciales" },
    { id: "novelas-ligeras-de-ciencia-ficcion", title: "Ciencia ficción" },
    { id: "novelas-ligeras-de-comedia", title: "Comedia" },
    { id: "novelas-ligeras-de-deportes", title: "Deportes" },
    { id: "novelas-ligeras-de-drama", title: "Drama" },
    { id: "novelas-ligeras-ecchi", title: "Ecchi" },
    { id: "novelas-ligeras-de-fantasia", title: "Fantasía" },
    { id: "novelas-ligeras-de-gender-bender", title: "Gender bender" },
    { id: "novelas-ligeras-de-harem", title: "Harem" },
    { id: "novelas-ligeras-historicas", title: "Históricas" },
    { id: "novelas-ligeras-de-horror", title: "Horror" },
    { id: "novelas-ligeras-de-mechas", title: "Mechas" },
    { id: "novelas-ligeras-de-misterio", title: "Misterio" },
    { id: "novelas-ligeras-psicologicas", title: "Psicológicas" },
    { id: "novelas-ligeras-de-recuentos-de-la-vida", title: "Recuentos de la vida" },
    { id: "novelas-ligeras-romanticas", title: "Romance" },
    { id: "novelas-ligeras-seinen", title: "Seinen" },
    { id: "novelas-ligeras-shojo", title: "Shojo" },
    { id: "novelas-ligeras-shonen", title: "Shonen" },
    { id: "novelas-ligeras-sobrenaturales", title: "Sobrenatural" },
    { id: "novelas-ligeras-de-tragedia", title: "Tragedia" },
    { id: "novelas-ligeras-de-vida-escolar", title: "Vida escolar" },
    { id: "novelas-ligeras-xuanhuan", title: "Xuanhuan" },
    { id: "novelas-ligeras-yuri", title: "Yuri" },
    { id: "novelas-ligeras-para-adultos", title: "Adulto" },
    { id: "novelas-ligeras-smut", title: "Smut" },
];

// Archivos por estado del atributo "Estado": /index.php/filtro/estado/{slug}/
const STATUS_SECTIONS = [
    { id: "en-proceso", title: "En proceso" },
    { id: "completado", title: "Completadas" },
    { id: "pausado", title: "Pausadas" },
];

// Secciones ordenadas con los parámetros estándar del catálogo de WooCommerce.
const ORDER_SECTIONS = [
    { id: "populares", title: "Populares", orderby: "popularity" },
    { id: "recientes", title: "Añadidas recientemente", orderby: "date" },
];

const ADULT_GENRES = new Set(["novelas-ligeras-para-adultos", "novelas-ligeras-smut"]);

// Los capítulos exclusivos para suscriptores redirigen a esta página.
const UNAUTHORIZED_MARKERS = /suscripcion-ingreso-no-autorizado|mepr-unauth-page|Ingreso No Autorizado|Gran Tumba de Nazarick/i;

interface CatalogItem {
    mangaId: string;
    title: string;
    cover: string;
    contentRating: ContentRating;
}

interface GridPage {
    items: CatalogItem[];
    hasNext: boolean;
}

interface FetchedPage {
    html: string;
    url: string;
}

interface NovaMetadata {
    page?: number;
    genre?: string;
}

function header(response: Response, name: string): string {
    for (const [key, value] of Object.entries(response.headers ?? {})) {
        if (key.toLowerCase() === name) return (value ?? "").toLowerCase();
    }
    return "";
}

// Detección barata, sin cuerpo: sirve también para las imágenes, que el sitio
// protege igual que el HTML. El "managed challenge" responde 403 y anuncia
// `cf-mitigated: challenge`.
function isCloudflareResponse(response: Response): boolean {
    if (header(response, "cf-mitigated") === "challenge") return true;
    const blocked = response.status === 403 || response.status === 503;
    return blocked && header(response, "server").includes("cloudflare");
}

function log(message: string): void {
    console.log(`[NovelasLigeras] ${message}`);
}

// El user-agent con el que salen las peticiones; el WebView del bypass debe
// usar el mismo o la cookie cf_clearance que obtenga no valdrá para ellas.
let cachedUserAgent = "";

function cloudflareResolutionRequest(): Request {
    const headers: Record<string, string> = {};
    if (cachedUserAgent) headers["user-agent"] = cachedUserAgent;
    return { url: `${WEB_URL}/`, method: "GET", headers };
}

// Las cookies llegan del puente nativo: `expires` puede venir como texto o
// número, y CookieStorageInterceptor llama a getTime() sin comprobarlo.
function normalizeCookie(cookie: Cookie): Cookie | undefined {
    if (!cookie?.name || !cookie.domain) return undefined;
    const raw = cookie.expires as unknown;
    let expires: Date | undefined;
    if (raw instanceof Date) expires = raw;
    else if (typeof raw === "string" || typeof raw === "number") expires = new Date(raw);
    if (expires && isNaN(expires.getTime())) expires = undefined;
    return { ...cookie, path: cookie.path || "/", expires };
}

function describeCookies(cookies: Cookie[]): string {
    if (cookies.length === 0) return "ninguna";
    return cookies
        .map((c) => `${c.name}@${c.domain}${c.expires ? ` (expira ${c.expires.toISOString()})` : " (sesión)"}`)
        .join(", ");
}

function cloudflareError(): CloudflareError {
    return new CloudflareError(
        cloudflareResolutionRequest(),
        "Cloudflare pide verificación: resuelve el desafío para novelasligeras.net y vuelve a intentarlo.",
    );
}

// El constructor revive las cookies guardadas y esto corre al evaluar el
// bundle: un estado corrupto tiraría abajo la extensión entera. Si falla, se
// descarta el estado y se vuelve a intentar.
function createCookieStorage(): CookieStorageInterceptor {
    try {
        return new CookieStorageInterceptor({ storage: "stateManager" });
    } catch {
        try {
            Application.setState(undefined, COOKIE_STATE_KEY);
            return new CookieStorageInterceptor({ storage: "stateManager" });
        } catch {
            return new CookieStorageInterceptor({ storage: "memory" });
        }
    }
}

// --- Ajuste NSFW (+18) ---
// Por defecto respeta el filtro de contenido adulto del perfil de la app;
// el usuario puede sobreescribirlo desde los ajustes de la extensión.
const NSFW_STATE_KEY = "novelasligeras.showNsfw";

function getShowNsfw(): boolean {
    const v = Application.getState(NSFW_STATE_KEY);
    if (typeof v === "boolean") return v;
    try {
        return typeof Application.filterAdultTitles === "boolean" ? !Application.filterAdultTitles : true;
    } catch {
        return true;
    }
}

class NovelasLigerasSettingsForm extends Form {
    private showNsfw = getShowNsfw();

    async updateShowNsfw(value: boolean): Promise<void> {
        this.showNsfw = value;
        Application.setState(value, NSFW_STATE_KEY);
        this.reloadForm();
    }

    override getSections() {
        return [
            Section(
                {
                    id: "contenido",
                    footer: "Oculta de la búsqueda, los listados y los géneros las novelas de las categorías Adulto y Smut. La sección Novedades no trae ese dato y no se filtra.",
                },
                [
                    ToggleRow("show_nsfw", {
                        title: "Mostrar contenido +18 (NSFW)",
                        value: this.showNsfw,
                        onValueChange: Application.Selector<
                            NovelasLigerasSettingsForm,
                            (value: boolean) => Promise<void>
                        >(this, "updateShowNsfw"),
                    }),
                ],
            ),
        ];
    }
}

class NovelasLigerasInterceptor extends PaperbackInterceptor {
    override async interceptRequest(request: Request): Promise<Request> {
        // Debe coincidir con el user-agent del WebView del bypass: la cookie
        // cf_clearance sólo vale para el user-agent con el que se obtuvo.
        cachedUserAgent = await Application.getDefaultUserAgent();
        request.headers = {
            ...request.headers,
            referer: `${WEB_URL}/`,
            "user-agent": cachedUserAgent,
            accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
            "accept-language": "es-ES,es;q=0.9",
        };
        return request;
    }

    override async interceptResponse(
        request: Request,
        response: Response,
        data: ArrayBuffer,
    ): Promise<ArrayBuffer> {
        if (isCloudflareResponse(response)) {
            const sent = Object.keys(request.cookies ?? {});
            log(
                `Cloudflare bloqueó ${request.url} (${response.status}); cookies enviadas: ` +
                    `${sent.join(", ") || "ninguna"}; user-agent: ${request.headers?.["user-agent"] ?? "?"}`,
            );
            throw cloudflareError();
        }
        return data;
    }
}

type NovelasLigerasImplementation = Extension &
    SearchResultsProviding &
    MangaProviding &
    ChapterProviding &
    DiscoverSectionProviding &
    SettingsFormProviding &
    CloudflareBypassRequestProviding;

export class NovelasLigerasExtension implements NovelasLigerasImplementation {
    requestManager = new NovelasLigerasInterceptor("main");
    // Guarda en el stateManager las cookies del bypass de Cloudflare (cf_clearance)
    // y las inyecta en cada petición, imágenes incluidas: el sitio entero está
    // detrás de un "managed challenge".
    cookieStorage = createCookieStorage();
    globalRateLimiter = new BasicRateLimiter("rateLimiter", {
        numberOfRequests: 2,
        bufferInterval: 1,
        ignoreImages: true,
    });

    private pageCache = new Map<string, { html: string; expiry: number }>();
    private pageRequests = new Map<string, Promise<string>>();
    private homeCache: { html: string; expiry: number } | undefined;

    async initialise(): Promise<void> {
        this.requestManager.registerInterceptor();
        this.cookieStorage.registerInterceptor();
        this.globalRateLimiter.registerInterceptor();
        log(`cookies guardadas al iniciar: ${describeCookies([...this.cookieStorage.cookies])}`);
    }

    async getSettingsForm(): Promise<Form> {
        return new NovelasLigerasSettingsForm();
    }

    // ---- Cloudflare ----

    private isCloudflareChallenge(response: Response, body: string): boolean {
        if (isCloudflareResponse(response)) return true;
        if (response.status !== 403 && response.status !== 503 && response.status !== 429) return false;
        return /_cf_chl_opt|challenge-platform|cf-turnstile|Just a moment|Comprobando que eres humano/i.test(body);
    }

    // Se implementa sólo el callback clásico (el que usa la propia capa de
    // compatibilidad 0.8 del toolchain). La variante nueva,
    // cloudflareBypassCompleted, obliga a la app a leer el localStorage del
    // WebView con un script que en la app actual falla con
    // "Return statements are only valid inside functions" y el bypass nunca
    // termina; con este callback la app sólo entrega las cookies.
    async saveCloudflareBypassCookies(cookies: Cookie[]): Promise<void> {
        const received = (cookies ?? []).map(normalizeCookie).filter((c): c is Cookie => c !== undefined);
        log(`bypass completado; cookies recibidas: ${describeCookies(received)}`);
        for (const cookie of received) this.cookieStorage.setCookie(cookie);
        const clearance = this.cookieStorage.cookies.find((c) => c.name === "cf_clearance");
        log(clearance ? `cf_clearance guardada para ${clearance.domain}` : "aviso: el bypass no entregó cf_clearance");
    }

    // ---- fetch helpers ----

    private async fetchPage(url: string): Promise<FetchedPage> {
        const [response, data] = await Application.scheduleRequest({ url, method: "GET" });
        const html = Application.arrayBufferToUTF8String(data);

        if (this.isCloudflareChallenge(response, html)) {
            log(`desafío de Cloudflare en ${url} (${response.status})`);
            throw cloudflareError();
        }
        if (response.status < 200 || response.status >= 300) {
            throw new Error(`La petición falló (${response.status}): ${url}`);
        }
        return { html, url: response.url || url };
    }

    private async fetchHtml(url: string): Promise<string> {
        return (await this.fetchPage(url)).html;
    }

    private productUrl(mangaId: string): string {
        return `${BASE_PATH}/producto/${mangaId}/`;
    }

    private async getProductPage(mangaId: string): Promise<string> {
        const cached = this.pageCache.get(mangaId);
        if (cached && cached.expiry > Date.now()) return cached.html;

        // Detalles y capítulos se piden a la vez: una sola descarga para ambos.
        const inFlight = this.pageRequests.get(mangaId);
        if (inFlight) return inFlight;

        const request = this.fetchHtml(this.productUrl(mangaId))
            .then((html) => {
                if (this.pageCache.size >= PAGE_CACHE_MAX) {
                    const oldest = this.pageCache.keys().next().value;
                    if (oldest !== undefined) this.pageCache.delete(oldest);
                }
                this.pageCache.set(mangaId, { html, expiry: Date.now() + PAGE_CACHE_TTL });
                return html;
            })
            .finally(() => {
                this.pageRequests.delete(mangaId);
            });
        this.pageRequests.set(mangaId, request);
        return request;
    }

    private async getHomePage(): Promise<string> {
        if (this.homeCache && this.homeCache.expiry > Date.now()) return this.homeCache.html;
        const html = await this.fetchHtml(`${WEB_URL}/`);
        this.homeCache = { html, expiry: Date.now() + HOME_CACHE_TTL };
        return html;
    }

    // ---- utils ----

    // IDs 0.9: solo alfanuméricos y `._-@()[]%?#+=/&:`.
    private toSafeId(id: string): string {
        return id.replace(/[^A-Za-z0-9._\-@()[\]%?#+=/&:]/g, (c) => {
            const enc = encodeURIComponent(c);
            if (enc !== c) return enc;
            return "%" + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0");
        });
    }

    private mangaIdFromUrl(href: string | undefined): string | undefined {
        const match = (href ?? "").match(/novelasligeras\.net\/index\.php\/producto\/([^/?#]+)\/?/);
        return match?.[1] ? this.toSafeId(match[1]) : undefined;
    }

    // Los capítulos son entradas normales de WordPress: /index.php/AAAA/MM/DD/slug/
    private chapterIdFromUrl(href: string | undefined): string | undefined {
        const match = (href ?? "").match(
            /novelasligeras\.net\/index\.php\/(\d{4}\/\d{2}\/\d{2}\/[^/?#]+)\/?(?:[?#].*)?$/,
        );
        return match?.[1] ? this.toSafeId(match[1]) : undefined;
    }

    private cleanText(text: string | undefined): string {
        return (text ?? "").replace(/ /g, " ").replace(/\s+/g, " ").trim();
    }

    private readonly typeMarker = /\s*\((?:NL|NW|LN|WN|Novela\s+(?:Ligera|Web))\)\s*$/i;

    // Los títulos del catálogo llevan el tipo entre paréntesis: "Slayers (NL)".
    private cleanTitle(raw: string | undefined): string {
        return this.cleanText(raw).replace(this.typeMarker, "").trim();
    }

    // Las portadas del grid cargan en diferido: el src es un SVG vacío y la
    // imagen real va en data-src (o en el primer candidato de data-srcset).
    private imageUrl(node: cheerio.Cheerio<cheerio.AnyNode>): string | undefined {
        const candidates = [
            node.attr("data-large_image"),
            node.attr("data-src"),
            node.attr("data-lazy-src"),
            node.attr("data-cfsrc"),
            node.attr("src"),
            (node.attr("data-srcset") ?? node.attr("srcset") ?? "").split(",")[0]?.trim().split(/\s+/)[0],
        ];
        for (const candidate of candidates) {
            const url = this.normalizeImageUrl(candidate);
            if (url) return url;
        }
        return undefined;
    }

    private normalizeImageUrl(url: string | undefined): string | undefined {
        let normalized = (url ?? "").trim();
        if (!normalized || normalized.startsWith("data:")) return undefined;
        if (normalized.startsWith("//")) normalized = "https:" + normalized;
        else if (normalized.startsWith("/")) normalized = WEB_URL + normalized;
        else if (normalized.startsWith("http://")) normalized = "https://" + normalized.slice(7);
        // Una URL con <, > o comillas rompería el XML del lector al serializarla.
        if (!normalized.startsWith("https://") || /[<>"'\s]/.test(normalized)) return undefined;
        return normalized;
    }

    private mapStatus(statusText: string): string | undefined {
        const s = statusText.toLowerCase();
        if (!s) return undefined;
        if (s.includes("complet") || s.includes("finaliz")) return "Completed";
        if (s.includes("paus") || s.includes("hiatus")) return "Hiatus";
        if (s.includes("cancel") || s.includes("abandon")) return "Cancelled";
        if (s.includes("proceso") || s.includes("curso") || s.includes("ongoing")) return "Ongoing";
        return undefined;
    }

    private ratingFromClasses(classes: string): ContentRating {
        for (const slug of ADULT_GENRES) {
            if (classes.includes(`product_cat-${slug}`)) return ContentRating.ADULT;
        }
        return ContentRating.MATURE;
    }

    // ---- catálogo (grid de The7) ----

    private parseGrid(html: string, currentPage: number): GridPage {
        const $ = cheerio.load(html);
        const items: CatalogItem[] = [];
        const seen = new Set<string>();

        $(".wf-cell").each((_, element) => {
            const cell = $(element);
            const link = cell.find('a[href*="/producto/"]').first();
            const mangaId = this.mangaIdFromUrl(link.attr("href"));
            if (!mangaId || seen.has(mangaId)) return;

            const title = this.cleanTitle(
                cell.attr("data-name") ||
                    cell.find("h4.entry-title a, .entry-title").first().text() ||
                    cell.find("img[alt]").first().attr("alt") ||
                    mangaId.replace(/-novela-(?:ligera|web)$/, "").replace(/-/g, " "),
            );
            if (!title) return;

            const image = cell.find("img").first();
            // El <article> de cada celda lleva las categorías como clases
            // (product_cat-…), así el rating coincide con el de la ficha.
            const classes = `${cell.attr("class") ?? ""} ${cell.find("article").first().attr("class") ?? ""}`;

            seen.add(mangaId);
            items.push({
                mangaId,
                title,
                cover: (image.length ? this.imageUrl(image) : undefined) ?? FALLBACK_COVER,
                contentRating: this.ratingFromClasses(classes),
            });
        });

        // El paginador de The7 numera cada enlace (data-page-num) y el grid
        // declara la página actual; la flecha "siguiente" por sí sola no
        // garantiza que exista otra página.
        const declared = parseInt($("[data-cur-page]").first().attr("data-cur-page") ?? "", 10);
        const current = Number.isFinite(declared) && declared > 0 ? declared : currentPage;
        let hasNext = false;
        let numbered = false;
        $("a.page-numbers[data-page-num]").not(".disabled").each((_, element) => {
            numbered = true;
            const page = parseInt($(element).attr("data-page-num") ?? "", 10);
            if (page > current) hasNext = true;
        });
        if (!numbered) {
            hasNext = $('a.next.page-numbers[href]:not([href="#"]), a.page-numbers.nav-next[href]:not([href="#"]):not(.disabled)').length > 0;
        }
        return { items, hasNext: hasNext && items.length > 0 };
    }

    // Más allá de la última página WordPress responde 404: es el final del
    // listado, no un error.
    private async fetchGrid(url: string, page: number): Promise<GridPage> {
        try {
            return this.parseGrid(await this.fetchHtml(url), page);
        } catch (error) {
            if (page > 1 && !(error instanceof CloudflareError) && /\(404\)/.test(String(error))) {
                return { items: [], hasNext: false };
            }
            throw error;
        }
    }

    private listingUrl(section: string, page: number, orderby?: string): string {
        if (orderby) {
            const base = page > 1 ? `${BASE_PATH}/page/${page}/` : `${BASE_PATH}/`;
            return `${base}?post_type=product&orderby=${orderby}`;
        }
        const base = `${BASE_PATH}/filtro/estado/${section}/`;
        return page > 1 ? `${base}page/${page}/` : base;
    }

    private genreUrl(slug: string, page: number): string {
        const base = `${BASE_PATH}/categoria-novela/${slug}/`;
        return page > 1 ? `${base}page/${page}/` : base;
    }

    private searchUrl(term: string, page: number, genre?: string): string {
        const base = page > 1 ? `${BASE_PATH}/page/${page}/` : `${BASE_PATH}/`;
        // Parámetros del buscador de productos del sitio (título, extracto,
        // categorías, atributos y etiquetas; sin SKU ni contenido completo).
        let params =
            `s=${encodeURIComponent(term)}&post_type=product&title=1&excerpt=1&content=0` +
            `&categories=1&attributes=1&tags=1&sku=0&orderby=popularity&ixwps=1`;
        if (genre) params += `&product_cat=${encodeURIComponent(genre)}`;
        return `${base}?${params}`;
    }

    // ---- detalles ----

    private attribute($: cheerio.CheerioAPI, name: string): string {
        return this.cleanText(
            $(`tr.woocommerce-product-attributes-item--attribute_pa_${name} td`).first().text(),
        );
    }

    private parseTagLinks($: cheerio.CheerioAPI, selector: string, pathSegment: string): Tag[] {
        const tags: Tag[] = [];
        const seen = new Set<string>();
        $(selector).each((_, element) => {
            const href = $(element).attr("href") ?? "";
            const match = href.match(new RegExp(`/${pathSegment}/([^/?#]+)/?`));
            const title = this.cleanText($(element).text());
            if (!match?.[1] || !title || seen.has(match[1])) return;
            seen.add(match[1]);
            tags.push({ id: this.toSafeId(match[1]), title });
        });
        return tags;
    }

    private parseSynopsis($: cheerio.CheerioAPI): string {
        const container = $(".woocommerce-product-details__short-description").first();
        const paragraphs: string[] = [];
        container.find("p, li, h2, h3, h4").each((_, element) => {
            const text = this.cleanText($(element).text());
            // La sinopsis cierra con un crédito ("Sinopsis por NOVA").
            if (!text || /^sinopsis\s+(?:por|de|traducida)\b/i.test(text)) return;
            paragraphs.push(text);
        });
        if (paragraphs.length > 0) return paragraphs.join("\n\n");

        const fallback = this.cleanText(container.text()) ||
            this.cleanText($('meta[property="og:description"]').attr("content")) ||
            this.cleanText($('meta[name="description"]').attr("content"));
        return fallback;
    }

    async getMangaDetails(mangaId: string): Promise<SourceManga> {
        const html = await this.getProductPage(mangaId);
        const $ = cheerio.load(html);

        const rawTitle = $("h1.product_title").first().text() || $("h1").first().text();
        const primaryTitle = this.cleanTitle(rawTitle) || mangaId.replace(/-/g, " ");

        const gallery = $(".woocommerce-product-gallery img").first();
        const thumbnailUrl =
            (gallery.length ? this.imageUrl(gallery) : undefined) ??
            this.normalizeImageUrl($('meta[property="og:image"]').attr("content")) ??
            FALLBACK_COVER;

        const secondaryTitles = this.attribute($, "nombres-alternativos")
            .split(/\s*[,;|]\s*/)
            .map((title) => title.trim())
            .filter((title) => title.length > 1 && title.length < 200)
            .filter((title) => title.toLowerCase() !== primaryTitle.toLowerCase());

        const genres = this.parseTagLinks($, ".posted_in a[href]", "categoria-novela");
        const tags = this.parseTagLinks($, ".tagged_as a[href]", "etiqueta-novela").slice(0, MAX_TAGS);
        const tagGroups: TagSection[] = [];
        if (genres.length > 0) tagGroups.push({ id: "generos", title: "Géneros", tags: genres });
        if (tags.length > 0) tagGroups.push({ id: "etiquetas", title: "Etiquetas", tags });

        const author = this.attribute($, "escritor");
        const artist = this.attribute($, "ilustrador");
        const isUnknown = (value: string) => /^no\s+disponible$|^desconocido$|^n\/a$/i.test(value);

        const type = this.attribute($, "tipo");
        const fansub = this.attribute($, "fansub");
        const country = this.attribute($, "pais");
        const additionalInfo: Record<string, string> = {};
        if (type) additionalInfo["Tipo"] = type;
        if (fansub) additionalInfo["Fansub"] = fansub;
        if (country) additionalInfo["País"] = country;

        const isAdult = genres.some((genre) => ADULT_GENRES.has(genre.id));

        return {
            mangaId,
            mangaInfo: {
                primaryTitle,
                secondaryTitles,
                thumbnailUrl,
                synopsis: this.parseSynopsis($) || "Sin descripción disponible.",
                contentRating: isAdult ? ContentRating.ADULT : ContentRating.MATURE,
                contentType: "novel",
                status: this.mapStatus(this.attribute($, "estado")),
                author: author && !isUnknown(author) ? author : undefined,
                artist: artist && !isUnknown(artist) ? artist : undefined,
                tagGroups: tagGroups.length > 0 ? tagGroups : undefined,
                additionalInfo: Object.keys(additionalInfo).length > 0 ? additionalInfo : undefined,
                shareUrl: this.productUrl(mangaId),
            },
        };
    }

    // ---- capítulos ----

    private publishDateFromId(chapterId: string): Date | undefined {
        const match = chapterId.match(/^(\d{4})\/(\d{2})\/(\d{2})\//);
        if (!match) return undefined;
        const date = new Date(Date.UTC(parseInt(match[1]!, 10), parseInt(match[2]!, 10) - 1, parseInt(match[3]!, 10)));
        return isNaN(date.getTime()) ? undefined : date;
    }

    async getChapters(sourceManga: SourceManga): Promise<Chapter[]> {
        const html = await this.getProductPage(sourceManga.mangaId);
        const $ = cheerio.load(html);

        // El índice vive en la pestaña "Descripción" de WooCommerce. Las reseñas
        // (#reviews), el formulario y los productos relacionados también
        // cuelgan de #content y pueden enlazar capítulos de otras novelas.
        const description = $("#tab-description, .woocommerce-Tabs-panel--description").first();
        let root: cheerio.Cheerio<cheerio.AnyNode>;
        if (description.length > 0) {
            root = description;
        } else if ($("#content").length > 0) {
            root = $("#content");
            root.find("#reviews, #comments, #respond, .commentlist, .related, .upsells").remove();
        } else {
            throw new Error(`La página no parece una ficha de novela: ${sourceManga.mangaId}`);
        }

        const chapters: Chapter[] = [];
        const seen = new Set<string>();

        // La ficha se maqueta con WPBakery: separadores "Volumen N" seguidos de
        // pestañas (una por capítulo) cuyos paneles enlazan cada parte. Se
        // recorre el documento en orden para saber el volumen de cada enlace.
        let volume: number | undefined;

        root.find(".dt-fancy-title, a[href]").each((_, element) => {
            const node = $(element);

            if (node.hasClass("dt-fancy-title")) {
                const heading = this.cleanText(node.text());
                const match = heading.match(/^(?:vol[uú]men|vol\.?|tomo|libro)\s*(\d+(?:[.,]\d+)?)\b/i);
                if (match?.[1]) volume = parseFloat(match[1].replace(",", "."));
                return;
            }

            const chapterId = this.chapterIdFromUrl(node.attr("href"));
            if (!chapterId || seen.has(chapterId)) return;
            seen.add(chapterId);

            let label = this.cleanText(node.text());
            if (!label || /^https?:\/\//i.test(label)) {
                label = chapterId
                    .replace(/^\d{4}\/\d{2}\/\d{2}\//, "")
                    .replace(/^novela-protegida-/, "")
                    .replace(/-novela-(?:ligera|web)$/, "")
                    .replace(/-/g, " ");
            }

            chapters.push({
                chapterId,
                sourceManga,
                // El orden de lectura es el del documento; el número de capítulo
                // real no sirve como índice porque prólogos, interludios y extras
                // no llevan número y cada capítulo se parte en varias entradas.
                chapNum: chapters.length + 1,
                title: volume === undefined ? label : `Vol. ${volume} · ${label}`,
                volume,
                langCode: "es",
                publishDate: this.publishDateFromId(chapterId),
            });
        });

        // Una novela recién anunciada tiene ficha (y hasta "Volumen 1") sin
        // enlaces todavía: lista vacía, no error.
        chapters.sort((a, b) => b.chapNum - a.chapNum);
        return chapters;
    }

    // ---- lector de novela ----

    private readonly allowedTags = new Set([
        "p", "br", "b", "strong", "i", "em", "u", "s", "blockquote", "hr",
        "h1", "h2", "h3", "h4", "h5", "h6", "ul", "ol", "li", "img", "figure",
    ]);

    private readonly blockTags = new Set([
        "div", "section", "article", "center", "header", "footer", "main",
        "aside", "table", "tbody", "thead", "tr", "td", "th", "pre", "figcaption",
    ]);

    private readonly standaloneTags = new Set([
        "h1", "h2", "h3", "h4", "h5", "h6", "blockquote", "hr", "ul", "ol", "figure", "p", "img",
    ]);

    private escapeXml(text: string): string {
        return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    }

    // El lector parsea el capítulo como XML estricto: una única raíz, etiquetas
    // vacías autocerradas, sólo las cinco entidades predefinidas y ningún
    // carácter fuera del rango Char de XML 1.0 (controles C0, U+FFFE/FFFF).
    private toXmlSafe(html: string): string {
        return html
            .replace(/[^\t\n\r -퟿-�\u{10000}-\u{10FFFF}]/gu, "")
            .replace(/<!--[\s\S]*?-->/g, "")
            .replace(/&nbsp;/g, "&#160;")
            .replace(/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/g, "&amp;")
            .replace(/<(br|hr)\s*\/?>/gi, "<$1/>")
            // Atributos entre comillas: un ">" dentro de alt no cierra la etiqueta.
            .replace(/<img\b((?:[^>"']|"[^"]*"|'[^']*')*?)\/?>/gi, "<img$1/>");
    }

    private isAdImage(src: string): boolean {
        return /anuncio|suscripci|publicidad|banner|patreon|donac|paypal|discord/i.test(src);
    }

    private isNavigationText(text: string): boolean {
        return /^(?:cap[ií]tulo\s*|parte\s*)?(?:anterior|siguiente|previo|next|prev|[ií]ndice|volver|inicio|[«»<>|\s-]*)$/i.test(text);
    }

    private pickChapterContainer($: cheerio.CheerioAPI): cheerio.Cheerio<cheerio.AnyNode> {
        // La página trae varias columnas de texto (anuncios, avisos); el
        // capítulo es la que más texto contiene.
        let best: cheerio.Cheerio<cheerio.AnyNode> | undefined;
        let bestLength = 0;
        $(".wpb_text_column.wpb_content_element > .wpb_wrapper").each((_, element) => {
            const length = this.cleanText($(element).text()).length;
            if (length > bestLength) {
                bestLength = length;
                best = $(element);
            }
        });
        if (best && bestLength > 0) return best;

        for (const selector of ["#content .post-content", "#content .entry-content", "#content", "article", "body"]) {
            const node = $(selector).first();
            if (node.length > 0 && this.cleanText(node.text()).length > 0) return node;
        }
        return $("body");
    }

    // Los <center> del sitio son casi siempre publicidad o avisos de
    // suscripción, pero un traductor puede centrar una ilustración, un
    // separador de escena o una nota: sólo se elimina lo que parece anuncio.
    private isAdBlock($: cheerio.CheerioAPI, node: cheerio.Cheerio<cheerio.AnyNode>): boolean {
        if (node.find("ins, script, .adsbygoogle, a[href*='suscripcion']").length > 0) return true;
        if (/^\s*publicidad\b/i.test(node.text())) return true;
        const images = node.find("img").toArray();
        if (images.length === 0) return false;
        return images.every((img) => {
            const src = this.imageUrl($(img)) ?? "";
            return !src || this.isAdImage(src);
        }) && this.cleanText(node.text()).length === 0;
    }

    private sanitizeChapterHtml(containerHtml: string, novelTitle: string): string {
        const $ = cheerio.load(containerHtml);

        $("center").each((_, element) => {
            const node = $(element);
            if (this.isAdBlock($, node)) node.remove();
            else node.replaceWith(node.contents());
        });

        $("script, style, noscript, iframe, ins, form, button, input, select, textarea, svg, .adsbygoogle, .sharedaddy, .code-block, .wp-block-buttons, .post-password-form").remove();

        // Enlaces: los que llevan a la suscripción o a la navegación del sitio
        // sobran en el lector; el resto se desenvuelve para conservar el texto.
        $("a").each((_, element) => {
            const node = $(element);
            const href = node.attr("href") ?? "";
            const text = this.cleanText(node.text());
            const isSiteLink = /suscripcion|nuestras-suscripciones|contactanos|\/producto\//i.test(href);
            if (isSiteLink || (node.find("img").length === 0 && this.isNavigationText(text))) node.remove();
            else node.replaceWith(node.contents());
        });

        const normalizedTitle = this.cleanTitle(novelTitle).toLowerCase();
        let firstHeading = true;

        $("body *").each((_, element) => {
            const node = $(element);
            const tag = (element as { tagName?: string }).tagName?.toLowerCase() ?? "";

            if (tag === "img") {
                const src = this.imageUrl(node);
                if (!src || this.isAdImage(src)) {
                    node.remove();
                    return;
                }
                const alt = this.cleanText(node.attr("alt")).replace(/[<>"]/g, "");
                for (const name of Object.keys(node.attr() ?? {})) node.removeAttr(name);
                node.attr("src", src);
                if (alt) node.attr("alt", alt);
                return;
            }

            for (const name of Object.keys(node.attr() ?? {})) node.removeAttr(name);

            // El <h1> repite el nombre de la novela ("… (NL)"), que el lector
            // ya muestra; cualquier otro h1 baja a h2.
            if (tag === "h1") {
                const raw = this.cleanText(node.text());
                const text = this.cleanTitle(raw).toLowerCase();
                const isNovelName = !text || text === normalizedTitle || (firstHeading && this.typeMarker.test(raw));
                firstHeading = false;
                if (isNovelName) node.remove();
                else node.replaceWith(`<h2>${this.escapeXml(this.cleanTitle(raw))}</h2>`);
                return;
            }
            if (/^h[2-6]$/.test(tag)) firstHeading = false;

            if (!this.allowedTags.has(tag)) {
                if (this.blockTags.has(tag)) node.after("<br>");
                node.replaceWith(node.contents());
            }
        });

        return this.buildParagraphs($);
    }

    // Agrupa en <p> reales los nodos sueltos entre saltos de línea: el lector
    // ignora los <br/> y sin párrafos el texto sale como un muro continuo.
    private buildParagraphs($: cheerio.CheerioAPI): string {
        const blocks: string[] = [];
        let buffer: string[] = [];

        // Espacios, &nbsp; y caracteres de anchura cero no cuentan como contenido;
        // las imágenes y los separadores <hr> sí, aunque no lleven texto.
        const hasContent = (html: string) =>
            html
                .replace(/<(?:img|hr)\b[^>]*>/gi, "x")
                .replace(/<[^>]+>/g, "")
                .replace(/&nbsp;|&#160;|&#xa0;|&#8203;|&#x200b;|[\s​-‍⁠﻿]/gi, "")
                .length > 0;

        const flush = () => {
            const inner = buffer.join("").trim();
            buffer = [];
            if (inner && hasContent(inner)) blocks.push(`<p>${inner}</p>`);
        };

        for (const node of $("body").contents().toArray()) {
            const tag = (node as { tagName?: string }).tagName?.toLowerCase() ?? "";

            if (tag === "br") {
                flush();
                continue;
            }
            if (this.standaloneTags.has(tag)) {
                flush();
                const html = $.html(node);
                if (hasContent(html)) blocks.push(html);
                continue;
            }
            buffer.push($.html(node));
        }
        flush();

        return blocks.join("\n");
    }

    private noticeHtml(title: string, text: string): string {
        return `<p><strong>${this.escapeXml(title)}</strong></p><p>${this.escapeXml(text)}</p>`;
    }

    async getChapterDetails(chapter: Chapter): Promise<ChapterDetails> {
        const page = await this.fetchPage(`${BASE_PATH}/${chapter.chapterId}/`);
        const $ = cheerio.load(page.html);
        const novelTitle = chapter.sourceManga.mangaInfo?.primaryTitle ?? "";

        const canonical = $('link[rel="canonical"]').attr("href") ?? "";
        const pageTitle = $("title").first().text();
        const isUnauthorized =
            UNAUTHORIZED_MARKERS.test(page.url) ||
            UNAUTHORIZED_MARKERS.test(canonical) ||
            UNAUTHORIZED_MARKERS.test(pageTitle);

        let body: string;
        if (isUnauthorized) {
            body = this.noticeHtml(
                "Capítulo exclusivo para suscriptores.",
                "novelasligeras.net sólo muestra este capítulo a sus suscriptores y no puede leerse desde aquí.",
            );
        } else if ($("form.post-password-form, .post-password-required").length > 0) {
            body = this.noticeHtml(
                "Capítulo protegido con contraseña.",
                "Este capítulo requiere una contraseña en novelasligeras.net y no puede mostrarse aquí.",
            );
        } else {
            const container = this.pickChapterContainer($);
            body = this.sanitizeChapterHtml($.html(container), novelTitle);
            if (!body.trim()) {
                throw new Error(`El capítulo no tiene contenido legible: ${chapter.chapterId}`);
            }
        }

        return {
            id: chapter.chapterId,
            mangaId: chapter.sourceManga.mangaId,
            type: "html",
            // Raíz única y xmlns de XHTML: sin el namespace el lector no aplica
            // la hoja de estilos de HTML y los <p> se muestran en línea.
            html: this.toXmlSafe(`<div xmlns="http://www.w3.org/1999/xhtml">${body}</div>`),
        };
    }

    // ---- búsqueda ----

    private toSearchItems(items: CatalogItem[]): SearchResultItem[] {
        return items.map((item) => ({
            mangaId: item.mangaId,
            title: item.title,
            imageUrl: item.cover,
            // Sin contentRating explícito la app marca el ítem como "Unknown"
            // y difumina la portada.
            contentRating: item.contentRating,
        }));
    }

    async getSearchResults(
        query: SearchQuery<Metadata>,
        metadata: Metadata | undefined,
    ): Promise<PagedResults<SearchResultItem>> {
        const page = (metadata as NovaMetadata | undefined)?.page ?? 1;
        // El género llega en la propia consulta (ítem del carrusel de géneros).
        const genre = (query.metadata as NovaMetadata | undefined)?.genre ?? "";
        const term = (query.title ?? "").trim();

        let url: string;
        if (term) url = this.searchUrl(term, page, genre || undefined);
        else if (genre) url = this.genreUrl(genre, page);
        else url = this.listingUrl("populares", page, "popularity");

        const grid = await this.fetchGrid(url, page);
        const showNsfw = getShowNsfw();
        return {
            items: this.toSearchItems(grid.items.filter((item) => showNsfw || item.contentRating !== ContentRating.ADULT)),
            metadata: grid.hasNext ? { page: page + 1 } : undefined,
        };
    }

    // ---- discover ----

    async getDiscoverSections(): Promise<DiscoverSection[]> {
        return [
            { id: "novedades", title: "Novedades", type: DiscoverSectionType.featured },
            ...ORDER_SECTIONS.map((section) => ({
                id: section.id,
                title: section.title,
                type: DiscoverSectionType.simpleCarousel,
            })),
            ...STATUS_SECTIONS.map((section) => ({
                id: section.id,
                title: section.title,
                type: DiscoverSectionType.simpleCarousel,
            })),
            { id: "generos", title: "Géneros", type: DiscoverSectionType.genres },
        ];
    }

    // La portada anuncia las últimas actualizaciones como bloques de imagen con
    // cabecera "Novela (NL): Volumen 7 Completo" enlazados a la ficha.
    private parseHomeUpdates(html: string): DiscoverSectionItem[] {
        const $ = cheerio.load(html);
        const items: DiscoverSectionItem[] = [];
        const seen = new Set<string>();

        $(".wpb_single_image").each((_, element) => {
            const block = $(element);
            const heading = this.cleanText(block.find(".wpb_singleimage_heading").first().text());
            const link = block.find('a[href*="/producto/"]').first();
            const mangaId = this.mangaIdFromUrl(link.attr("href"));
            if (!heading || !mangaId || seen.has(mangaId)) return;

            const image = block.find("img").first();
            const imageUrl = image.length ? this.imageUrl(image) : undefined;
            if (!imageUrl) return;

            // Algunos nombres llevan dos puntos ("Re:Zero…"): se corta en la
            // marca de tipo "(NL)" si existe y, si no, en el último separador.
            const split =
                heading.match(/^(.*\((?:NL|NW|LN|WN)\))\s*:\s*(.+)$/i) ??
                heading.match(/^(.*):\s*([^:]+)$/);
            const title = this.cleanTitle(split?.[1] ?? heading) || heading;
            const summary = split?.[2]?.trim();

            seen.add(mangaId);
            items.push({
                type: "featuredCarouselItem",
                mangaId,
                imageUrl,
                title,
                summary,
                contentRating: ContentRating.MATURE,
            });
        });

        return items;
    }

    async getDiscoverSectionItems(
        section: DiscoverSection,
        metadata: Metadata | undefined,
    ): Promise<PagedResults<DiscoverSectionItem>> {
        const page = (metadata as NovaMetadata | undefined)?.page ?? 1;

        if (section.id === "novedades") {
            return { items: this.parseHomeUpdates(await this.getHomePage()), metadata: undefined };
        }

        if (section.id === "generos") {
            const showNsfw = getShowNsfw();
            const items: DiscoverSectionItem[] = GENRES.filter((genre) => showNsfw || !ADULT_GENRES.has(genre.id)).map((genre) => ({
                type: "genresCarouselItem",
                name: genre.title,
                searchQuery: { title: "", metadata: { genre: genre.id } },
                contentRating: ADULT_GENRES.has(genre.id) ? ContentRating.ADULT : ContentRating.MATURE,
            }));
            return { items, metadata: undefined };
        }

        const order = ORDER_SECTIONS.find((candidate) => candidate.id === section.id);
        const url = order
            ? this.listingUrl(section.id, page, order.orderby)
            : this.listingUrl(section.id, page);

        const grid = await this.fetchGrid(url, page);
        const showNsfw = getShowNsfw();
        const items: DiscoverSectionItem[] = grid.items
            .filter((item) => showNsfw || item.contentRating !== ContentRating.ADULT)
            .map((item) => ({
                type: "simpleCarouselItem",
                mangaId: item.mangaId,
                imageUrl: item.cover,
                title: item.title,
                contentRating: item.contentRating,
            }));

        return { items, metadata: grid.hasNext ? { page: page + 1 } : undefined };
    }
}

export const NovelasLigeras = new NovelasLigerasExtension();
