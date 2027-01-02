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

// URLs base — zonatmo.org (renacimiento del ZonaTMO/TMO original, misma estructura Laravel)
const WEB_URL = "https://zonatmo.org";
const FALLBACK_COVER = fallbackCover("ZonaTMO");
// Hosts propios (el sitio y sus subdominios storage/storage2 de imágenes): sólo ellos reciben
// el referer del sitio y sólo sus respuestas pueden contar como desafío de Cloudflare.
const HOSTS = new HostPolicy(["zonatmo.org"]);

// Caché del HTML de /library/{id} (compartido por getMangaDetails y getChapters)
const SERIES_CACHE_TTL = 60_000;
const SERIES_CACHE_MAX = 30;
const COOKIE_STATE_KEY = "cookie_store_cookies";
// Género "+18" de la biblioteca: excluirlo en el servidor deja las páginas casi completas
// cuando el ajuste +18 está apagado (el resto se descarta por la insignia de la card).
const ADULT_GENRE_PARAM = "&exclude_genders%5B%5D=27";

interface ZonaMetadata {
    page?: number;
}

// --- Ajuste NSFW (+18) ---
// Por defecto respeta el filtro de contenido adulto del perfil de la app;
// el usuario puede sobreescribirlo desde los ajustes de la extensión.
const NSFW_STATE_KEY = "zonatmo.showNsfw";

function getShowNsfw(): boolean {
    const v = Application.getState(NSFW_STATE_KEY);
    if (typeof v === "boolean") return v;
    try {
        return typeof Application.filterAdultTitles === "boolean" ? !Application.filterAdultTitles : true;
    } catch {
        return true;
    }
}

class ZonaTMOSettingsForm extends Form {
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
                    footer: "Oculta de la búsqueda y de las secciones las obras que ZonaTMO marca como +18.",
                },
                [
                    ToggleRow("show_nsfw", {
                        title: "Mostrar contenido +18 (NSFW)",
                        value: this.showNsfw,
                        onValueChange: Application.Selector<
                            ZonaTMOSettingsForm,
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
        "Cloudflare pide verificación: resuelve el desafío para zonatmo.org y vuelve a intentarlo.",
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

class ZonaTMOInterceptor extends PaperbackInterceptor {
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
        // Sólo en hosts propios: el bypass se resuelve en el sitio y no vale para un host ajeno.
        if (HOSTS.isOwn(request.url) && isCloudflareChallenge(response)) throw cloudflareError();
        return data;
    }
}

type ZonaTMOImplementation = Extension &
    SearchResultsProviding &
    MangaProviding &
    ChapterProviding &
    DiscoverSectionProviding &
    SettingsFormProviding &
    CloudflareBypassRequestProviding;

export class ZonaTMOExtension implements ZonaTMOImplementation {
    requestManager = new ZonaTMOInterceptor("main");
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
        return new ZonaTMOSettingsForm();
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
        if (HOSTS.isOwn(url) && isCloudflareChallenge(response, body)) throw cloudflareError();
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

        const data = await this.fetchText(`${WEB_URL}/library/${mangaId}`);
        if (this.seriesCache.size >= SERIES_CACHE_MAX) this.seriesCache.clear();
        this.seriesCache.set(mangaId, { data, expiry: now + SERIES_CACHE_TTL });
        return data;
    }

    // ---- utils ----

    // IDs 0.9: solo alfanuméricos y `._-@()[]%?#+=/&:` (la barra `/` está permitida,
    // así que "manhwa/6426/solo-leveling" es un ID válido tal cual).
    private toSafeId(id: string): string {
        return id.replace(/[^A-Za-z0-9._\-@()[\]%?#+=/&:]/g, (c) => {
            const enc = encodeURIComponent(c);
            if (enc !== c) return enc;
            return "%" + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0");
        });
    }

    private mapStatus(statusText: string): string {
        const s = (statusText || "").toLowerCase();
        if (s.includes("finalizado") || s.includes("completado")) return "Completed";
        if (s.includes("pausa")) return "Hiatus";
        if (s.includes("cancelado")) return "Cancelled";
        return "Ongoing";
    }

    // Fechas relativas del listado de capítulos: "1 month ago" / "hace 2 días"
    private parseRelativeDate(text: string): Date | undefined {
        const t = (text || "").toLowerCase().trim();
        const m = t.match(/(\d+)\s*(second|segundo|minute|minuto|hour|hora|day|d[ií]a|week|semana|month|mes|year|año|anio)/);
        if (!m) return undefined;
        const amount = m[1];
        const unit = m[2];
        // Grupos opcionales sólo en el tipo: sin ellos la fecha no es interpretable.
        if (!amount || !unit) return undefined;
        const n = parseInt(amount, 10) || 0;
        const MS: Record<string, number> = {
            second: 1e3, segundo: 1e3,
            minute: 6e4, minuto: 6e4,
            hour: 36e5, hora: 36e5,
            day: 864e5, "día": 864e5, "dia": 864e5,
            week: 6048e5, semana: 6048e5,
            month: 26298e5, mes: 26298e5,
            year: 315576e5, "año": 315576e5, anio: 315576e5,
        };
        const ms = MS[unit] ?? MS[unit.replace(/s$/, "")] ?? 0;
        return ms ? new Date(Date.now() - n * ms) : undefined;
    }

    // Parsea las cards de /biblioteca (búsqueda y discover comparten markup)
    private parseLibraryCards(html: string): { mangaId: string; title: string; imageUrl: string; isAdult: boolean }[] {
        const $ = cheerio.load(html);
        const out: { mangaId: string; title: string; imageUrl: string; isAdult: boolean }[] = [];
        const seen = new Set<string>();

        $("div.element").each((_i, el) => {
            const card = $(el);
            const a = card.find("a").first();
            const href = a.attr("href") || "";
            const idMatch = href.match(/\/library\/(.+)$/);
            if (!idMatch) return;
            const idPath = idMatch[1];
            if (!idPath) return;
            const mangaId = this.toSafeId(idPath);
            if (!mangaId || seen.has(mangaId)) return;

            const title =
                card.find("h4.text-truncate").attr("title")?.trim() ||
                card.find("h4.text-truncate").text().trim();
            const image =
                card.find("img.cover-bg-img").attr("src") ||
                card.find("[data-bg]").attr("data-bg") ||
                FALLBACK_COVER;

            if (!title) return;
            seen.add(mangaId);
            // Insignia "+18" de la card (span.book-meta-mature)
            const isAdult = card.find(".book-meta-mature").length > 0;
            out.push({ mangaId, title, imageUrl: image, isAdult });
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

        // Nov 2026: la ficha se rediseñó (cabecera .zt-hd__*); se conservan los
        // selectores antiguos (element-title, book-thumbnail...) como respaldo.
        const titleEl = $("h1.zt-hd__title, h1.element-title").first();
        const ogTitle = ($('meta[property="og:title"]').attr("content") || "")
            .replace(/^Ver\s+/i, "")
            .replace(/\s+Online Gratis\s*\|.*$/i, "")
            .trim();
        const title =
            titleEl.contents().filter((_i, el) => el.type === "text").text().trim() ||
            titleEl.text().trim() ||
            ogTitle ||
            mangaId;

        const altTitles = $(".zt-hd__alts li")
            .map((_i, el) => $(el).text().trim())
            .get()
            .filter(Boolean);
        if (altTitles.length === 0) {
            const alt = $(".zt-hd__alt").first().text().trim();
            if (alt) altTitles.push(alt);
        }

        const imageCandidates = [
            $(".zt-hd__cover img").first().attr("src"),
            $("img.book-thumbnail").attr("src"),
            $('meta[property="og:image"]').attr("content"),
        ];
        const image = imageCandidates.find((u) => typeof u === "string" && u.startsWith("https://")) || FALLBACK_COVER;

        const rawSynopsis = ($(".zt-hd__syn").first().text() || $("p.element-description").text()).trim();
        const synopsis = /[\p{L}\p{N}]/u.test(rawSynopsis) ? rawSynopsis : "Sin descripción disponible.";

        // Estado: el modificador de clase (--publishing/--ended/...) es más estable que el texto
        const stateEl = $("[class*='zt-hd__state--']").first();
        const stateClass = stateEl.attr("class") || "";
        const status = stateClass.includes("--ended")
            ? "Completed"
            : stateClass.includes("--hiatus")
              ? "Hiatus"
              : stateClass.includes("--cancelled")
                ? "Cancelled"
                : this.mapStatus(stateEl.text() || $("span.book-status").text());

        // Autor: enlace con filter_by=author
        const author = $('a[href*="filter_by=author"]').first().text().trim() || undefined;

        // Géneros: enlaces /tag/<slug> (antes badges a genders[])
        const tags: Tag[] = [];
        const seenTags = new Set<string>();
        $("a.zt-hd__genre, h6 a.badge.badge-primary").each((_i, el) => {
            const label = $(el).text().trim();
            if (!label) return;
            const slug = ($(el).attr("href") || "").match(/\/tag\/([a-z0-9-]+)/i)?.[1];
            const id =
                slug ||
                label
                    .normalize("NFD")
                    .replace(/[̀-ͯ]/g, "")
                    .toLowerCase()
                    .replace(/[^a-z0-9]+/g, "-");
            if (seenTags.has(id)) return;
            seenTags.add(id);
            tags.push({ id, title: label });
        });
        // Tipo (manga/manhwa/...) desde el propio ID
        const type = mangaId.match(/^([a-z_]+)\//)?.[1];
        if (type) tags.push({ id: type, title: type.toUpperCase() });

        const tagGroups: TagSection[] = [];
        if (tags.length > 0) tagGroups.push({ id: "genres", title: "Géneros", tags });

        // Aviso "+18" de la ficha (o el género /tag/18)
        const isAdult = $("#manga-mature-notice").length > 0 || seenTags.has("18");

        return {
            mangaId,
            mangaInfo: {
                primaryTitle: title,
                secondaryTitles: altTitles,
                thumbnailUrl: image,
                synopsis,
                contentRating: isAdult ? ContentRating.ADULT : ContentRating.MATURE,
                status,
                author,
                tagGroups,
                shareUrl: `${WEB_URL}/library/${mangaId}`,
            },
        };
    }

    // ---- chapters ----

    // Fecha exacta de una subida ("21/04/2026"). Al mediodía UTC: a medianoche, en América
    // saldría el día anterior. Las de hoy no pueden quedar en el futuro.
    private parseUploadDate(text: string): Date | undefined {
        const m = text.match(/\b(\d{2})\/(\d{2})\/(\d{4})\b/);
        if (!m) return undefined;
        return new Date(Math.min(Date.UTC(Number(m[3]), Number(m[2]) - 1, Number(m[1]), 12), Date.now()));
    }

    async getChapters(sourceManga: SourceManga): Promise<Chapter[]> {
        const html = await this.getSeriesHTML(sourceManga.mangaId);
        const $ = cheerio.load(html);

        const chapters: Chapter[] = [];
        const seen = new Set<string>();

        $("li.upload-link").each((_i, el) => {
            const row = $(el);

            // Enlaces de lectura → id y bloque de cada subida. Un capítulo puede tener varias (de
            // otro grupo, o repetida porque a la primera le faltan páginas): se listan todas.
            const uploads = new Map<string, ReturnType<typeof row.parent>>();
            row.find('a[href*="/view_uploads/"]').each((_j, a) => {
                const uploadId = ($(a).attr("href") || "").split("/").filter(Boolean).pop() || "";
                if (uploadId && !uploads.has(uploadId)) uploads.set(uploadId, $(a).parent());
            });

            // Número de capítulo (attr data-chapter-number, fallback al texto)
            let chapNum = parseFloat(row.attr("data-chapter-number") || "");
            const nameText = row.find(".chapter-number").first().text().trim();
            if (isNaN(chapNum)) {
                const numText = nameText.match(/(?:cap[íi]tulo|cap\.?)\s*([\d.]+)/i)?.[1];
                chapNum = numText ? parseFloat(numText) : 0;
            }

            // Fecha relativa ("1 month ago"): solo si la subida no trae la suya
            const relativeDate = this.parseRelativeDate(row.find(".chapter-row-date").first().text());

            for (const [uploadId, block] of uploads) {
                if (seen.has(uploadId)) continue;
                seen.add(uploadId);
                const group = block.find('a[href*="/groups/"]').first().text().trim();
                chapters.push({
                    chapterId: uploadId,
                    sourceManga,
                    title: nameText || undefined,
                    chapNum: chapNum || 0,
                    version: group || (uploads.size > 1 ? "Sin grupo" : undefined),
                    publishDate: this.parseUploadDate(block.text()) ?? relativeDate,
                    langCode: "es",
                });
            }
        });

        chapters.sort((a, b) => b.chapNum - a.chapNum);
        return chapters;
    }

    async getChapterDetails(chapter: Chapter): Promise<ChapterDetails> {
        const html = await this.fetchText(`${WEB_URL}/view_uploads/${chapter.chapterId}`);
        const $ = cheerio.load(html);

        const pages: string[] = [];
        $("img.reader-image").each((_i, el) => {
            const src = ($(el).attr("data-src") || $(el).attr("src") || "").trim();
            if (src.startsWith("https://")) pages.push(src);
        });
        // Fallback: contenedores del lector
        if (pages.length === 0) {
            $("div.reader-img-wrap img").each((_i, el) => {
                const src = ($(el).attr("data-src") || $(el).attr("src") || "").trim();
                if (src.startsWith("https://")) pages.push(src);
            });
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
        const page = (metadata as ZonaMetadata | undefined)?.page ?? 1;
        const term = encodeURIComponent(query.title ?? "");
        const showNsfw = getShowNsfw();
        const html = await this.fetchText(
            `${WEB_URL}/biblioteca?title=${term}&filter_by=title&page=${page}${showNsfw ? "" : ADULT_GENRE_PARAM}`,
        );

        // Sin contentRating explícito la app trata el ítem como "Unknown" y
        // difumina la portada con una "U"; se declara siempre.
        const items: SearchResultItem[] = this.parseLibraryCards(html)
            .filter((t) => showNsfw || !t.isAdult)
            .map((t) => ({
                mangaId: t.mangaId,
                title: t.title,
                imageUrl: t.imageUrl,
                contentRating: t.isAdult ? ContentRating.ADULT : ContentRating.MATURE,
            }));

        return { items, metadata: this.hasNextPage(html) ? { page: page + 1 } : undefined };
    }

    // ---- discover ----

    async getDiscoverSections(): Promise<DiscoverSection[]> {
        return [
            { id: "populares", title: "Lo más popular", type: DiscoverSectionType.featured },
            { id: "nuevos", title: "Últimos añadidos", type: DiscoverSectionType.simpleCarousel },
        ];
    }

    async getDiscoverSectionItems(
        section: DiscoverSection,
        metadata: Metadata | undefined,
    ): Promise<PagedResults<DiscoverSectionItem>> {
        const page = (metadata as ZonaMetadata | undefined)?.page ?? 1;
        const orderItem = section.id === "populares" ? "likes_count" : "creation";
        const showNsfw = getShowNsfw();
        const html = await this.fetchText(
            `${WEB_URL}/biblioteca?order_item=${orderItem}&order_dir=desc&filter_by=title&page=${page}${showNsfw ? "" : ADULT_GENRE_PARAM}`,
        );

        const isFeatured = section.type === DiscoverSectionType.featured;
        const items: DiscoverSectionItem[] = this.parseLibraryCards(html)
            .filter((t) => showNsfw || !t.isAdult)
            .map((t) => {
                const base = {
                    mangaId: t.mangaId,
                    imageUrl: t.imageUrl,
                    title: t.title,
                    contentRating: t.isAdult ? ContentRating.ADULT : ContentRating.MATURE,
                };
                return isFeatured
                    ? { type: "featuredCarouselItem" as const, ...base }
                    : { type: "simpleCarouselItem" as const, ...base };
            });

        return { items, metadata: this.hasNextPage(html) ? { page: page + 1 } : undefined };
    }
}

export const ZonaTMO = new ZonaTMOExtension();
