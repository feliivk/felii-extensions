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

import { fallbackCover, HostPolicy, HttpStatusError, isCloudflareChallenge, isOk } from "../shared/net";

// manga-oni.com — sitio Laravel en español; las imágenes viven en oni.ntr-files.online
const WEB_URL = "https://manga-oni.com";
const FALLBACK_COVER = fallbackCover("MangaOni");
// Hosts propios (el sitio y su CDN de imágenes): sólo ellos reciben el referer del sitio.
const HOSTS = new HostPolicy(["manga-oni.com", "ntr-files.online"]);
// El bypass de Cloudflare se resuelve en el sitio y su cookie no vale para el CDN, que es
// otro dominio: sólo un desafío del propio sitio se anuncia como resoluble.
const SITE_HOSTS = new HostPolicy(["manga-oni.com"]);

// Caché del HTML de la ficha (compartido por getMangaDetails y getChapters)
const SERIES_CACHE_TTL = 60_000;
const SERIES_CACHE_MAX = 30;
const COOKIE_STATE_KEY = "cookie_store_cookies";

// Prefijos de tipo válidos en las URLs de serie: /<tipo>/<slug>/
const TYPE_PREFIXES = ["manga", "manhwa", "manhua", "oneshot", "novela"];

interface OniMetadata {
    page?: number;
}

// --- Ajuste NSFW (+18) ---
// Por defecto respeta el filtro de contenido adulto del perfil de la app;
// el usuario puede sobreescribirlo desde los ajustes de la extensión.
const NSFW_STATE_KEY = "mangaoni.showNsfw";

function getShowNsfw(): boolean {
    const v = Application.getState(NSFW_STATE_KEY);
    if (typeof v === "boolean") return v;
    try {
        return typeof Application.filterAdultTitles === "boolean" ? !Application.filterAdultTitles : true;
    } catch {
        return true;
    }
}

class MangaOniSettingsForm extends Form {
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
                    footer: "Aplica a las secciones de descubrimiento (el directorio del sitio oculta el +18 por defecto). La búsqueda del sitio no distingue el contenido +18 y no se filtra.",
                },
                [
                    ToggleRow("show_nsfw", {
                        title: "Mostrar contenido +18 (NSFW)",
                        value: this.showNsfw,
                        onValueChange: Application.Selector<
                            MangaOniSettingsForm,
                            (value: boolean) => Promise<void>
                        >(this, "updateShowNsfw"),
                    }),
                ],
            ),
        ];
    }
}

// El WebView del bypass debe usar el mismo user-agent que las peticiones,
// o la cookie cf_clearance que obtenga no valdrá para ellas.
let cachedUserAgent = "";

// La app muestra un aviso que abre el sitio en un WebView para resolver el desafío.
function cloudflareError(): CloudflareError {
    const headers: Record<string, string> = {};
    if (cachedUserAgent) headers["user-agent"] = cachedUserAgent;
    return new CloudflareError(
        { url: `${WEB_URL}/`, method: "GET", headers },
        "Cloudflare pide verificación: resuelve el desafío para manga-oni.com y vuelve a intentarlo.",
    );
}

// Las cookies llegan del puente nativo: `expires` puede venir como texto o número.
function normalizeCookie(cookie: Cookie): Cookie | undefined {
    if (!cookie?.name || !cookie.domain) return undefined;
    const raw = cookie.expires as unknown;
    let expires: Date | undefined;
    if (raw instanceof Date) expires = raw;
    else if (typeof raw === "string" || typeof raw === "number") expires = new Date(raw);
    if (expires && isNaN(expires.getTime())) expires = undefined;
    return { ...cookie, path: cookie.path || "/", expires };
}

// Un estado de cookies corrupto no debe tirar abajo la extensión al cargar el bundle.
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

class MangaOniInterceptor extends PaperbackInterceptor {
    override async interceptRequest(request: Request): Promise<Request> {
        cachedUserAgent = await Application.getDefaultUserAgent();
        request.headers = {
            ...request.headers,
            // El referer delata qué sitio se lee: no se envía a hosts ajenos.
            ...(HOSTS.isOwn(request.url) ? { referer: `${WEB_URL}/` } : {}),
            "user-agent": cachedUserAgent,
            accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
        };
        return request;
    }

    override async interceptResponse(
        request: Request,
        response: Response,
        data: ArrayBuffer,
    ): Promise<ArrayBuffer> {
        // El "managed challenge" se anuncia con la cabecera cf-mitigated (también en imágenes).
        // Sólo en el sitio: el bypass se resuelve allí y no vale para otro dominio.
        if (SITE_HOSTS.isOwn(request.url) && isCloudflareChallenge(response)) throw cloudflareError();
        return data;
    }
}

type MangaOniImplementation = Extension &
    SearchResultsProviding &
    MangaProviding &
    ChapterProviding &
    DiscoverSectionProviding &
    SettingsFormProviding &
    CloudflareBypassRequestProviding;

export class MangaOniExtension implements MangaOniImplementation {
    requestManager = new MangaOniInterceptor("main");
    // Guarda las cookies del bypass de Cloudflare (cf_clearance) y las reenvía en cada petición.
    cookieStorage = createCookieStorage();
    globalRateLimiter = new BasicRateLimiter("rateLimiter", {
        numberOfRequests: 3,
        bufferInterval: 1,
        ignoreImages: true,
    });

    private seriesCache = new Map<string, { data: string; expiry: number }>();

    async initialise(): Promise<void> {
        this.requestManager.registerInterceptor();
        this.cookieStorage.registerInterceptor();
        this.globalRateLimiter.registerInterceptor();
    }

    async getSettingsForm(): Promise<Form> {
        return new MangaOniSettingsForm();
    }

    // Callback clásico del bypass: la app sólo entrega las cookies del WebView.
    async saveCloudflareBypassCookies(cookies: Cookie[]): Promise<void> {
        for (const cookie of cookies ?? []) {
            const normalized = normalizeCookie(cookie);
            if (normalized) this.cookieStorage.setCookie(normalized);
        }
    }

    // ---- fetch helpers ----

    private async fetchText(url: string): Promise<string> {
        const [response, data] = await Application.scheduleRequest({ url, method: "GET" });
        const body = Application.arrayBufferToUTF8String(data);
        if (SITE_HOSTS.isOwn(url) && isCloudflareChallenge(response, body)) throw cloudflareError();
        // Una página de error (404, 5xx...) no es contenido: ni se analiza ni se guarda en caché.
        if (!isOk(response.status)) {
            throw new HttpStatusError(response.status, url, `El sitio rechazó la petición (${response.status}): ${url}`);
        }
        return body;
    }

    private async getSeriesHTML(mangaId: string): Promise<string> {
        const now = Date.now();
        const cached = this.seriesCache.get(mangaId);
        if (cached && cached.expiry > now) return cached.data;

        const data = await this.fetchText(`${WEB_URL}/${mangaId}/`);
        if (this.seriesCache.size >= SERIES_CACHE_MAX) this.seriesCache.clear();
        this.seriesCache.set(mangaId, { data, expiry: now + SERIES_CACHE_TTL });
        return data;
    }

    // ---- utils ----

    // IDs 0.9: solo alfanuméricos y `._-@()[]%?#+=/&:` (la barra `/` está permitida,
    // así que "manga/dragon-ball-super" es un ID válido tal cual).
    private toSafeId(id: string): string {
        return id.replace(/[^A-Za-z0-9._\-@()[\]%?#+=/&:]/g, (c) => {
            const enc = encodeURIComponent(c);
            if (enc !== c) return enc;
            return "%" + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0");
        });
    }

    private mapStatus(statusText: string): string {
        const s = (statusText || "").toLowerCase();
        if (s.includes("completo") || s.includes("finalizado")) return "Completed";
        if (s.includes("pausa")) return "Hiatus";
        if (s.includes("cancelado")) return "Cancelled";
        return "Ongoing";
    }

    // El lector entrega las páginas en un base64 inline (`var unicap = '...'`);
    // JavaScriptCore no expone atob, así que se decodifica a mano (contenido ASCII).
    private decodeBase64(input: string): string {
        const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        const clean = input.replace(/[^A-Za-z0-9+/]/g, "");
        let out = "";
        for (let i = 0; i < clean.length; i += 4) {
            const e1 = alphabet.indexOf(clean.charAt(i));
            const e2 = alphabet.indexOf(clean.charAt(i + 1));
            const e3 = alphabet.indexOf(clean.charAt(i + 2));
            const e4 = alphabet.indexOf(clean.charAt(i + 3));
            if (e1 < 0 || e2 < 0) break;
            out += String.fromCharCode((e1 << 2) | (e2 >> 4));
            if (e3 >= 0) out += String.fromCharCode(((e2 & 15) << 4) | (e3 >> 2));
            if (e3 >= 0 && e4 >= 0) out += String.fromCharCode(((e3 & 3) << 6) | e4);
        }
        return out;
    }

    // Parsea las cards de /directorio y /buscar (comparten markup: a[itemprop=url])
    private parseCards(html: string): { mangaId: string; title: string; imageUrl: string }[] {
        const $ = cheerio.load(html);
        const out: { mangaId: string; title: string; imageUrl: string }[] = [];
        const seen = new Set<string>();

        $('a[itemprop="url"]').each((_i, el) => {
            const card = $(el);
            const href = card.attr("href") || "";
            const m = href.match(/manga-oni\.com\/([a-z]+)\/([^/]+)\/?$/);
            if (!m) return;
            const tipo = m[1];
            const slug = m[2];
            if (!tipo || !slug || !TYPE_PREFIXES.includes(tipo)) return;
            const mangaId = this.toSafeId(`${tipo}/${slug}`);
            if (!mangaId || seen.has(mangaId)) return;

            const img = card.find("img").first();
            const title = img.attr("alt")?.trim() || card.find("span").first().text().trim();
            // Portada: data-src (lazyload lozad) tiene prioridad sobre src (default.gif)
            let image = img.attr("data-src") || img.attr("src") || FALLBACK_COVER;
            if (image.startsWith("//")) image = "https:" + image;
            if (image.includes("default.gif") || !image.startsWith("https://")) image = FALLBACK_COVER;

            if (!title) return;
            seen.add(mangaId);
            out.push({ mangaId, title, imageUrl: image });
        });
        return out;
    }

    private hasNextPage(html: string): boolean {
        return /rel="next"/.test(html);
    }

    // ---- manga details ----

    async getMangaDetails(mangaId: string): Promise<SourceManga> {
        const html = await this.getSeriesHTML(mangaId);
        const $ = cheerio.load(html);

        const title = $("h1.post-title").first().text().trim() || mangaId;

        let image =
            $("a.portada img").first().attr("src") ||
            $('meta[property="og:image"]').attr("content") ||
            FALLBACK_COVER;
        if (image.startsWith("//")) image = "https:" + image;
        if (!image.startsWith("https://")) image = FALLBACK_COVER;

        // Sinopsis: #sinopsis trae un <h3>Sinopsis</h3> por delante
        const sinopsisEl = $("#sinopsis");
        sinopsisEl.find("h3").remove();
        const synopsis = sinopsisEl.text().trim() || "Sin descripción disponible.";

        // #info-i: "Alterno: ... / Autor: ... / Estado: ..."
        const infoHtml = $("#info-i").html() || "";
        const alterno = infoHtml.match(/<strong>Alterno:<\/strong>([^<]*)/)?.[1];
        const secondaryTitles = (alterno || "")
            .split(",")
            .map((t) => t.trim())
            .filter((t) => t.length > 0);
        const author = infoHtml.match(/<strong>Autor:<\/strong>([^<]*)/)?.[1]?.trim() || undefined;

        const status = this.mapStatus($("#desarrollo").text() || $("#info-i .estado").last().text());

        // Tipo (manga/manhwa/...) desde el propio ID
        const tags: Tag[] = [];
        const type = mangaId.match(/^([a-z_]+)\//)?.[1];
        if (type) tags.push({ id: type, title: type.toUpperCase() });

        const tagGroups: TagSection[] = [];
        if (tags.length > 0) tagGroups.push({ id: "tipo", title: "Tipo", tags });

        return {
            mangaId,
            mangaInfo: {
                primaryTitle: title,
                secondaryTitles,
                thumbnailUrl: image,
                synopsis,
                contentRating: ContentRating.MATURE,
                status,
                author,
                tagGroups,
                shareUrl: `${WEB_URL}/${mangaId}/`,
            },
        };
    }

    // ---- chapters ----

    async getChapters(sourceManga: SourceManga): Promise<Chapter[]> {
        const html = await this.getSeriesHTML(sourceManga.mangaId);
        const $ = cheerio.load(html);

        const chapters: Chapter[] = [];
        const seen = new Set<string>();

        $('#c_list a[href*="/lector/"], #c_list a[href*="/leer/"]').each((_i, el) => {
            const row = $(el);

            // /lector/<slug>/<id>/ (a veces con /cascada/ al final); en las novelas, /leer/
            const href = row.attr("href") || "";
            const uploadId = href.match(/\/(?:lector|leer)\/[^/]+\/(\d+)/)?.[1] || "";
            if (!uploadId || seen.has(uploadId)) return;

            const timeEl = row.find("span.timeago").first();
            const nameText = row.find("h3.entry-title-h2").first().text().replace(/\s+/g, " ").trim();

            // Número de capítulo (attr data-num del timeago, fallback al texto)
            let chapNum = parseFloat(timeEl.attr("data-num") || "");
            if (isNaN(chapNum)) {
                const numText = nameText.match(/cap[íi]tulo\s*([\d.]+)/i)?.[1];
                chapNum = numText ? parseFloat(numText) : 0;
            }

            // Fecha absoluta: datetime="2026-07-13 20:31:32" (UTC)
            let publishDate: Date | undefined;
            const dt = timeEl.attr("datetime");
            if (dt) {
                const parsed = new Date(dt.replace(" ", "T") + "Z");
                if (!isNaN(parsed.getTime())) publishDate = parsed;
            }

            seen.add(uploadId);
            chapters.push({
                chapterId: uploadId,
                sourceManga,
                title: nameText || undefined,
                chapNum: chapNum || 0,
                publishDate,
                langCode: "es",
            });
        });

        chapters.sort((a, b) => b.chapNum - a.chapNum);
        return chapters;
    }

    async getChapterDetails(chapter: Chapter): Promise<ChapterDetails> {
        // El slug de la serie es la segunda parte del ID ("manga/dragon-ball-super")
        const [type, slug] = chapter.sourceManga.mangaId.split("/");
        if (!slug) throw new Error(`ID de manga inválido: ${chapter.sourceManga.mangaId}`);

        // Las novelas son páginas escaneadas con el mismo formato, pero en otra ruta.
        const reader = type === "novela" ? "leer" : "lector";
        const html = await this.fetchText(`${WEB_URL}/${reader}/${slug}/${chapter.chapterId}/`);

        // Las páginas van en un base64: atob(unicap) = "<dirCDN>||[\"001.webp?up=...\",...]||..."
        const encoded = html.match(/var\s+unicap\s*=\s*'([^']+)'/)?.[1];
        if (!encoded) throw new Error(`No se encontró el contenido del capítulo ${chapter.chapterId}`);

        const parts = this.decodeBase64(encoded).split("||");
        const listRaw = parts[1];
        // El prefijo del CDN llega en un blob del sitio: se exige https
        // (con upgrade de las rutas protocol-relative "//host/...")
        let dir = parts[0] ?? "";
        if (dir.startsWith("//")) dir = "https:" + dir;
        if (!dir.startsWith("https://") || !listRaw) throw new Error(`Contenido del capítulo ${chapter.chapterId} con formato inesperado`);

        let names: unknown;
        try {
            names = JSON.parse(listRaw.replace(/&quot;/g, '"'));
        } catch {
            throw new Error(`Contenido del capítulo ${chapter.chapterId} con formato inesperado`);
        }

        const pages: string[] = [];
        if (Array.isArray(names)) {
            for (const name of names) {
                if (typeof name === "string" && name.length > 0) pages.push(dir + name);
            }
        }
        // Un capítulo sin páginas se abriría en blanco y sin aviso.
        if (pages.length === 0) throw new Error(`No se encontraron páginas en el capítulo ${chapter.chapterId}`);

        return { id: chapter.chapterId, mangaId: chapter.sourceManga.mangaId, pages };
    }

    // ---- search ----

    async getSearchResults(
        query: SearchQuery<Metadata>,
        metadata: Metadata | undefined,
    ): Promise<PagedResults<SearchResultItem>> {
        const page = (metadata as OniMetadata | undefined)?.page ?? 1;
        const term = encodeURIComponent(query.title ?? "");
        // Ojo: el formulario del sitio usa name="s", pero el backend espera "q"
        const html = await this.fetchText(`${WEB_URL}/buscar?q=${term}&p=${page}`);

        // Sin contentRating explícito la app difumina la portada con una "U"
        const items: SearchResultItem[] = this.parseCards(html).map((t) => ({
            mangaId: t.mangaId,
            title: t.title,
            imageUrl: t.imageUrl,
            contentRating: ContentRating.MATURE,
        }));

        return { items, metadata: this.hasNextPage(html) ? { page: page + 1 } : undefined };
    }

    // ---- discover ----

    async getDiscoverSections(): Promise<DiscoverSection[]> {
        return [
            { id: "populares", title: "Lo más visto", type: DiscoverSectionType.featured },
            { id: "recientes", title: "Últimos añadidos", type: DiscoverSectionType.simpleCarousel },
        ];
    }

    async getDiscoverSectionItems(
        section: DiscoverSection,
        metadata: Metadata | undefined,
    ): Promise<PagedResults<DiscoverSectionItem>> {
        const page = (metadata as OniMetadata | undefined)?.page ?? 1;
        const filtro = section.id === "populares" ? "visitas" : "id";
        // adulto: "false" = mostrar todo, "0" = sin +18 (lo que el sitio aplica por defecto)
        const adulto = getShowNsfw() ? "false" : "0";
        const html = await this.fetchText(`${WEB_URL}/directorio?filtro=${filtro}&orden=desc&adulto=${adulto}&p=${page}`);

        const isFeatured = section.type === DiscoverSectionType.featured;
        const items: DiscoverSectionItem[] = this.parseCards(html).map((t) =>
            isFeatured
                ? { type: "featuredCarouselItem", mangaId: t.mangaId, imageUrl: t.imageUrl, title: t.title, contentRating: ContentRating.MATURE }
                : { type: "simpleCarouselItem", mangaId: t.mangaId, imageUrl: t.imageUrl, title: t.title, contentRating: ContentRating.MATURE },
        );

        return { items, metadata: this.hasNextPage(html) ? { page: page + 1 } : undefined };
    }
}

export const MangaOni = new MangaOniExtension();
