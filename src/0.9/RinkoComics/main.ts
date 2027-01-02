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
    MangaProviding,
    Metadata,
    PagedResults,
    PaperbackInterceptor,
    Request,
    Response,
    SearchQuery,
    SearchResultItem,
    SearchResultsProviding,
    SourceManga,
    Tag,
    TagSection,
} from "@paperback/types";
import * as cheerio from "cheerio";

import { fallbackCover, HostPolicy, HttpStatusError, isCloudflareChallenge, isOk } from "../shared/net";

// rinkocomics.com — WordPress con el tema "ComicWorld" detrás de Cloudflare.
// Fichas en /comic/<slug>/, capítulos en /chapter/<slug>/, páginas en cdn.rinkocomics.com.
const WEB_URL = "https://rinkocomics.com";
const AJAX_URL = `${WEB_URL}/wp-admin/admin-ajax.php`;
const FALLBACK_COVER = fallbackCover("RinkoComics");
// Hosts propios: la web (portadas en /wp-content) y su CDN de páginas (cdn.).
const HOSTS = new HostPolicy(["rinkocomics.com"]);

const SERIES_CACHE_TTL = 60_000;
const SERIES_CACHE_MAX = 30;
// load_more_chapters devuelve 20 capítulos por llamada: 100 vueltas = 2000 capítulos
const MAX_CHAPTER_BATCHES = 100;
const COOKIE_STATE_KEY = "cookie_store_cookies";

const MONTHS: Record<string, number> = {
    jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
};

// Orden del listado /comic/?sort=...
const LIST_SECTIONS: Record<string, { title: string; sort: string; type: DiscoverSectionType }> = {
    latest: { title: "Latest updates", sort: "updated", type: DiscoverSectionType.simpleCarousel },
    popular: { title: "Most viewed", sort: "views", type: DiscoverSectionType.prominentCarousel },
    newest: { title: "New series", sort: "new", type: DiscoverSectionType.simpleCarousel },
};

interface RinkoMetadata {
    page?: number;
    // Formas del texto buscado a las que aún les quedan páginas
    terms?: string[];
    // Series ya mostradas: una misma puede salir por las dos formas, en páginas distintas
    seen?: string[];
}

interface RinkoSearchMetadata {
    genre?: string;
}

interface ListItem {
    mangaId: string;
    title: string;
    imageUrl: string;
    subtitle?: string;
}

// El WebView del bypass debe usar el mismo user-agent que las peticiones,
// o la cookie cf_clearance que obtenga no valdrá para ellas.
let cachedUserAgent = "";

function cloudflareError(): CloudflareError {
    const headers: Record<string, string> = {};
    if (cachedUserAgent) headers["user-agent"] = cachedUserAgent;
    return new CloudflareError(
        { url: `${WEB_URL}/`, method: "GET", headers },
        "Cloudflare pide verificación: resuelve el desafío para rinkocomics.com y vuelve a intentarlo.",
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

class RinkoComicsInterceptor extends PaperbackInterceptor {
    override async interceptRequest(request: Request): Promise<Request> {
        cachedUserAgent = await Application.getDefaultUserAgent();
        request.headers = {
            accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
            ...request.headers,
            // El Referer delata el sitio: sólo se envía a sus propios hosts.
            ...(HOSTS.isOwn(request.url) ? { referer: `${WEB_URL}/` } : {}),
            "user-agent": cachedUserAgent,
        };
        return request;
    }

    override async interceptResponse(
        request: Request,
        response: Response,
        data: ArrayBuffer,
    ): Promise<ArrayBuffer> {
        // El "managed challenge" de Cloudflare se anuncia con `cf-mitigated: challenge`.
        // Un 403/503 cualquiera servido por Cloudflare no lo es, y en un host ajeno
        // el bypass (que se resuelve contra rinkocomics.com) no arreglaría nada.
        if (HOSTS.isOwn(request.url) && isCloudflareChallenge(response)) throw cloudflareError();
        return data;
    }
}

type RinkoComicsImplementation = Extension &
    SearchResultsProviding &
    MangaProviding &
    ChapterProviding &
    DiscoverSectionProviding &
    CloudflareBypassRequestProviding;

export class RinkoComicsExtension implements RinkoComicsImplementation {
    requestManager = new RinkoComicsInterceptor("main");
    cookieStorage = createCookieStorage();
    globalRateLimiter = new BasicRateLimiter("rateLimiter", {
        numberOfRequests: 4,
        bufferInterval: 1,
        ignoreImages: true,
    });

    private seriesCache = new Map<string, { data: string; expiry: number }>();

    async initialise(): Promise<void> {
        this.requestManager.registerInterceptor();
        this.cookieStorage.registerInterceptor();
        this.globalRateLimiter.registerInterceptor();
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
        const html = Application.arrayBufferToUTF8String(data);
        if (HOSTS.isOwn(url) && isCloudflareChallenge(response, html)) throw cloudflareError();
        if (response.status === 404) throw new HttpStatusError(404, url, `No encontrado en Rinko Comics: ${url}`);
        if (!isOk(response.status)) {
            throw new HttpStatusError(response.status, url, `La petición falló (${response.status}): ${url}`);
        }
        return html;
    }

    private async postForm(url: string, form: Record<string, string>): Promise<string> {
        // Cuerpo urlencoded como texto: así no depende de cómo serialice la app un objeto.
        const body = Object.entries(form)
            .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
            .join("&");
        const [response, data] = await Application.scheduleRequest({
            url,
            method: "POST",
            headers: {
                "content-type": "application/x-www-form-urlencoded; charset=UTF-8",
                accept: "application/json, text/javascript, */*; q=0.01",
                "x-requested-with": "XMLHttpRequest",
            },
            body,
        });
        const text = Application.arrayBufferToUTF8String(data);
        if (HOSTS.isOwn(url) && isCloudflareChallenge(response, text)) throw cloudflareError();
        if (!isOk(response.status)) {
            throw new HttpStatusError(response.status, url, `La petición falló (${response.status}): ${url}`);
        }
        return text;
    }

    private async getSeriesHTML(mangaId: string): Promise<string> {
        const now = Date.now();
        const cached = this.seriesCache.get(mangaId);
        if (cached && cached.expiry > now) return cached.data;

        const data = await this.fetchText(this.seriesUrl(mangaId));
        // Un aviso de mantenimiento también responde 200: saldría como una serie sin capítulos
        if (!/id=["']cw(?:Chapters|Synopsis)["']/.test(data)) {
            throw new Error("Rinko Comics no mostró la ficha de la serie; vuelve a intentarlo.");
        }
        if (this.seriesCache.size >= SERIES_CACHE_MAX) this.seriesCache.clear();
        this.seriesCache.set(mangaId, { data, expiry: now + SERIES_CACHE_TTL });
        return data;
    }

    // ---- utils ----

    private seriesUrl(mangaId: string): string {
        return `${WEB_URL}/comic/${mangaId}/`;
    }

    // IDs 0.9: solo alfanuméricos y `._-@()[]%?#+=/&:`. Los slugs de WordPress ya
    // vienen percent-encodeados cuando llevan caracteres no ASCII.
    private toSafeId(id: string): string {
        return id.replace(/[^A-Za-z0-9._\-@()[\]%?#+=/&:]/g, (c) => {
            const enc = encodeURIComponent(c);
            if (enc !== c) return enc;
            return "%" + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0");
        });
    }

    private slugFrom(href: string | undefined, kind: "comic" | "chapter"): string {
        const m = (href || "").match(new RegExp(`/${kind}/([^/?#]+)/?(?:[?#].*)?$`));
        return m?.[1] ? this.toSafeId(m[1]) : "";
    }

    private absolute(url: string | undefined): string {
        let u = (url || "").trim();
        if (u.startsWith("//")) u = "https:" + u;
        else if (u.startsWith("/")) u = WEB_URL + u;
        return u.startsWith("https://") ? u : "";
    }

    // La imagen más grande del srcset (la portada original), con src de respaldo.
    private bestImage(img: cheerio.Cheerio<cheerio.Element>): string {
        let best = "";
        let bestWidth = 0;
        for (const part of (img.attr("srcset") || "").split(",")) {
            const [url, size] = part.trim().split(/\s+/);
            const width = parseInt(size || "", 10);
            if (url && !isNaN(width) && width > bestWidth) {
                bestWidth = width;
                best = url;
            }
        }
        return this.absolute(best) || this.absolute(img.attr("src"));
    }

    private mapStatus(text: string): string {
        const s = (text || "").toLowerCase();
        if (s.includes("complete")) return "Completed";
        if (s.includes("season")) return "Hiatus";
        if (s.includes("hiatus")) return "Hiatus";
        if (s.includes("drop") || s.includes("cancel")) return "Cancelled";
        return "Ongoing";
    }

    // "Nov 27, 2026 · 22,462 views" → fecha; sin depender del parser de Date del motor
    private parseDate(text: string): Date | undefined {
        const m = text.match(/([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2}),\s*(\d{4})/);
        if (!m) return undefined;
        const month = MONTHS[(m[1] ?? "").toLowerCase()];
        if (month === undefined) return undefined;
        const date = new Date(Date.UTC(parseInt(m[3] ?? "", 10), month, parseInt(m[2] ?? "", 10)));
        return isNaN(date.getTime()) ? undefined : date;
    }

    // JavaScriptCore no expone atob: base64 → bytes a mano.
    private base64ToBytes(input: string): Uint8Array {
        const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        const clean = input.replace(/[^A-Za-z0-9+/]/g, "");
        // Ojo: indexOf("") devuelve 0, así que fuera de rango (tras quitar el
        // relleno "=") hay que dar -1 a mano o salen bytes basura al final.
        const at = (i: number): number => (i < clean.length ? alphabet.indexOf(clean.charAt(i)) : -1);
        const bytes: number[] = [];
        for (let i = 0; i < clean.length; i += 4) {
            const e1 = at(i);
            const e2 = at(i + 1);
            const e3 = at(i + 2);
            const e4 = at(i + 3);
            if (e1 < 0 || e2 < 0) break;
            bytes.push(((e1 << 2) | (e2 >> 4)) & 0xff);
            if (e3 >= 0) bytes.push((((e2 & 15) << 4) | (e3 >> 2)) & 0xff);
            if (e3 >= 0 && e4 >= 0) bytes.push((((e3 & 3) << 6) | e4) & 0xff);
        }
        return new Uint8Array(bytes);
    }

    // #cwPages: base64 de [clave de 16 bytes][JSON XOR clave]; el JSON es la lista de URLs.
    // (Mismo algoritmo que reader-v2.js del sitio.)
    private decodePages(encoded: string): string[] {
        const raw = this.base64ToBytes(encoded);
        if (raw.length <= 16) return [];
        const out = new Uint8Array(raw.length - 16);
        for (let i = 0; i < out.length; i++) {
            out[i] = (raw[i + 16] ?? 0) ^ (raw[i % 16] ?? 0);
        }
        let list: unknown;
        try {
            list = JSON.parse(Application.arrayBufferToUTF8String(out.buffer as ArrayBuffer));
        } catch {
            return [];
        }
        if (!Array.isArray(list)) return [];
        return list
            .filter((u): u is string => typeof u === "string")
            .map((u) => this.absolute(u))
            .filter((u) => u.length > 0);
    }

    // Cards del listado /comic/ (búsqueda, géneros y órdenes comparten markup)
    private parseList(html: string): ListItem[] {
        const $ = cheerio.load(html);
        const out: ListItem[] = [];
        const seen = new Set<string>();

        $('li a.group[href*="/comic/"]').each((_i, el) => {
            const card = $(el);
            const mangaId = this.slugFrom(card.attr("href"), "comic");
            if (!mangaId || seen.has(mangaId)) return;

            const spans = card.children("span");
            const title = spans.filter(".line-clamp-2").first().text().trim() || card.find("img").attr("alt")?.trim() || "";
            if (!title) return;
            const img = card.find("img").first();
            const imageUrl = this.absolute(img.attr("src")) || FALLBACK_COVER;
            const subtitle = spans.last().not(".line-clamp-2").text().trim() || undefined;

            seen.add(mangaId);
            out.push({ mangaId, title, imageUrl, subtitle });
        });
        return out;
    }

    private hasNextListPage(html: string, page: number): boolean {
        return html.includes(`/comic/page/${page + 1}/`);
    }

    private listUrl(page: number, params: Record<string, string>): string {
        const query = Object.entries(params)
            .filter(([, v]) => v.length > 0)
            .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
            .join("&");
        const path = page > 1 ? `/comic/page/${page}/` : "/comic/";
        return `${WEB_URL}${path}${query ? `?${query}` : ""}`;
    }

    // Filas a.chapter-item de la ficha y de load_more_chapters. Los capítulos de pago
    // (is-locked, href="#") no se pueden leer sin comprarlos: se omiten.
    private parseChapterItems(html: string, sourceManga: SourceManga, seen: Set<string>): Chapter[] {
        const $ = cheerio.load(html);
        const chapters: Chapter[] = [];

        $("a.chapter-item").each((_i, el) => {
            const row = $(el);
            if (row.hasClass("is-locked")) return;
            const chapterId = this.slugFrom(row.attr("href"), "chapter");
            if (!chapterId || seen.has(chapterId)) return;

            const info = row.children("span").first();
            const label = info.children("span").first().text().replace(/\s+/g, " ").trim();
            const meta = info.children("span").eq(1).text();

            let chapNum = parseFloat(label.match(/chapter\s*(\d+(?:\.\d+)?)/i)?.[1] ?? "");
            if (isNaN(chapNum)) {
                const m = chapterId.match(/-chapter-(\d+)(?:-(\d+))?$/);
                chapNum = m ? parseFloat(m[2] ? `${m[1]}.${m[2]}` : m[1] ?? "") : 0;
            }
            if (isNaN(chapNum)) chapNum = 0;

            // "Chapter 151" a secas no aporta nada: la app ya muestra el número
            const title = /^chapter\s*\d+(?:\.\d+)?$/i.test(label) ? undefined : label || undefined;

            seen.add(chapterId);
            chapters.push({
                chapterId,
                sourceManga,
                title,
                chapNum,
                publishDate: this.parseDate(meta),
                langCode: "en",
            });
        });
        return chapters;
    }

    // ---- manga details ----

    async getMangaDetails(mangaId: string): Promise<SourceManga> {
        const html = await this.getSeriesHTML(mangaId);
        const $ = cheerio.load(html);

        const title =
            $("h1").first().text().trim() ||
            $('meta[property="og:title"]').attr("content")?.replace(/\s*[-|–]\s*Rinko Comics.*$/i, "").trim() ||
            mangaId;

        const cover = $("aside img.wp-post-image").first();
        const thumbnailUrl =
            (cover.length ? this.bestImage(cover) : "") ||
            this.absolute($('meta[property="og:image"]').attr("content")) ||
            FALLBACK_COVER;

        // Ficha: <dl> con pares dt/dd (Status, Type, Chapters, Views)
        const facts: Record<string, string> = {};
        $("dl dt").each((_i, el) => {
            const key = $(el).text().trim().toLowerCase();
            const value = $(el).next("dd").text().trim();
            if (key && value && !(key in facts)) facts[key] = value;
        });

        const paragraphs = $("#cwSynopsis p")
            .map((_i, el) => $(el).text().replace(/\s+/g, " ").trim())
            .get()
            .filter((p: string) => p.length > 0);
        const synopsis = paragraphs.join("\n\n") || $("#cwSynopsis").text().trim() || "No synopsis available.";

        const secondaryTitles: string[] = [];
        $("p").each((_i, el) => {
            const text = $(el).text().replace(/\s+/g, " ").trim();
            const m = text.match(/^Also known as:\s*(.+)$/i);
            if (!m || secondaryTitles.length > 0) return;
            for (const alt of (m[1] ?? "").split(/\s*[,;|]\s*/)) {
                if (alt && alt !== title) secondaryTitles.push(alt);
            }
        });

        const genres: Tag[] = [];
        $('a.chip[href*="/comics_genres/"]').each((_i, el) => {
            const id = ($(el).attr("href") || "").match(/\/comics_genres\/([^/?#]+)/)?.[1];
            const name = $(el).text().trim();
            if (id && name && !genres.some((g) => g.id === id)) genres.push({ id: this.toSafeId(id), title: name });
        });

        const tagGroups: TagSection[] = [];
        if (genres.length > 0) tagGroups.push({ id: "genres", title: "Genres", tags: genres });
        const type = facts["type"];
        if (type) tagGroups.push({ id: "type", title: "Type", tags: [{ id: this.toSafeId(type.toLowerCase()), title: type }] });

        return {
            mangaId,
            mangaInfo: {
                primaryTitle: title,
                secondaryTitles,
                thumbnailUrl,
                synopsis,
                contentRating: ContentRating.MATURE,
                status: this.mapStatus(facts["status"] ?? ""),
                tagGroups,
                shareUrl: this.seriesUrl(mangaId),
            },
        };
    }

    // ---- chapters ----

    async getChapters(sourceManga: SourceManga): Promise<Chapter[]> {
        const html = await this.getSeriesHTML(sourceManga.mangaId);
        const seen = new Set<string>();
        const $ = cheerio.load(html);

        const chapters = this.parseChapterItems($("#cwChapters").html() || "", sourceManga, seen);

        // La ficha trae los 20 primeros; el resto llega de 20 en 20 por admin-ajax
        // (action=load_more_chapters), con el nonce público de comicworld_ajax.
        const more = $("#cwMoreChapters");
        const nonce = html.match(/comicworld_ajax\s*=\s*\{[^}]*"nonce"\s*:\s*"([^"]+)"/)?.[1];
        const comicId = more.attr("data-comic-id");
        if (more.length && nonce && comicId) {
            let offset = parseInt(more.attr("data-offset") || "20", 10) || 20;
            const order = more.attr("data-order") || "desc";
            for (let batch = 0; batch < MAX_CHAPTER_BATCHES; batch++) {
                const raw = await this.postForm(AJAX_URL, {
                    action: "load_more_chapters",
                    nonce,
                    comic_id: comicId,
                    offset: String(offset),
                    order,
                    ui: "v2",
                });
                let json: { success?: boolean; data?: { html?: string; count?: number } };
                try {
                    json = JSON.parse(raw);
                } catch {
                    throw new Error(`Respuesta inesperada al cargar capítulos de ${sourceManga.mangaId}`);
                }
                // El final de la lista llega como success con count 0. Sin success es un fallo, quizá por un
                // nonce caducado en la ficha guardada, y la lista quedaría cortada sin aviso.
                if (json?.success !== true) {
                    this.seriesCache.delete(sourceManga.mangaId);
                    throw new Error(
                        `Rinko Comics no devolvió todos los capítulos de ${sourceManga.mangaId}; vuelve a intentarlo.`,
                    );
                }
                const part = (json.data?.html ?? "").trim();
                const count = Number(json.data?.count ?? 0);
                if (!part || !count) break;
                chapters.push(...this.parseChapterItems(part, sourceManga, seen));
                offset += count;
            }
        }

        chapters.sort((a, b) => b.chapNum - a.chapNum);
        return chapters;
    }

    async getChapterDetails(chapter: Chapter): Promise<ChapterDetails> {
        const html = await this.fetchText(`${WEB_URL}/chapter/${chapter.chapterId}/`);

        const encoded = html.match(/<script[^>]*id=["']cwPages["'][^>]*>([\s\S]*?)<\/script>/i)?.[1]?.trim();
        if (!encoded) {
            if (/is-locked|cwGate|data-reason=["']login_required/i.test(html)) {
                throw new Error("Este capítulo es de pago en Rinko Comics y no se puede leer sin desbloquearlo.");
            }
            throw new Error(`No se encontraron las páginas del capítulo ${chapter.chapterId}`);
        }

        const pages = this.decodePages(encoded);
        if (pages.length === 0) throw new Error(`No se pudieron decodificar las páginas del capítulo ${chapter.chapterId}`);

        return { id: chapter.chapterId, mangaId: chapter.sourceManga.mangaId, pages };
    }

    // ---- search ----

    async getSearchResults(
        query: SearchQuery<Metadata>,
        metadata: Metadata | undefined,
    ): Promise<PagedResults<SearchResultItem>> {
        const genre = (query.metadata as RinkoSearchMetadata | undefined)?.genre ?? "";
        const term = (query.title ?? "").trim();
        // El sitio distingue ' de ’, unos títulos llevan una y otros la otra, y el teclado del iPhone
        // escribe la segunda: se buscan las dos formas.
        const forms = [...new Set([term.replace(/[’‘]/g, "'"), term.replace(/['‘]/g, "’")])];
        const { page = 1, terms = forms, seen = [] } = (metadata as RinkoMetadata | undefined) ?? {};

        const items = new Map<string, SearchResultItem>();
        const pending: string[] = [];
        for (const q of terms) {
            const html = await this.fetchText(
                this.listUrl(page, { q, "genres[]": genre, sort: term ? "az" : "views" }),
            );
            for (const t of this.parseList(html)) {
                if (seen.includes(t.mangaId)) continue;
                items.set(t.mangaId, {
                    mangaId: t.mangaId,
                    title: t.title,
                    imageUrl: t.imageUrl,
                    subtitle: t.subtitle,
                    contentRating: ContentRating.MATURE,
                });
            }
            if (this.hasNextListPage(html, page)) pending.push(q);
        }

        return {
            items: [...items.values()],
            metadata:
                pending.length > 0 ? { page: page + 1, terms: pending, seen: [...seen, ...items.keys()] } : undefined,
        };
    }

    // ---- discover ----

    async getDiscoverSections(): Promise<DiscoverSection[]> {
        return [
            { id: "editors", title: "Editor's choice", type: DiscoverSectionType.featured },
            ...Object.entries(LIST_SECTIONS).map(([id, s]) => ({ id, title: s.title, type: s.type })),
            { id: "genres", title: "Genres", type: DiscoverSectionType.genres },
        ];
    }

    async getDiscoverSectionItems(
        section: DiscoverSection,
        metadata: Metadata | undefined,
    ): Promise<PagedResults<DiscoverSectionItem>> {
        if (section.id === "editors") return { items: await this.getEditorsChoice() };
        if (section.id === "genres") return { items: await this.getGenres() };

        const list = LIST_SECTIONS[section.id];
        if (!list) return { items: [] };

        const page = (metadata as RinkoMetadata | undefined)?.page ?? 1;
        const html = await this.fetchText(this.listUrl(page, { sort: list.sort }));
        const itemType = list.type === DiscoverSectionType.prominentCarousel ? "prominentCarouselItem" : "simpleCarouselItem";

        const items: DiscoverSectionItem[] = this.parseList(html).map((t) => ({
            type: itemType,
            mangaId: t.mangaId,
            imageUrl: t.imageUrl,
            title: t.title,
            subtitle: t.subtitle,
            contentRating: ContentRating.MATURE,
        }));

        return { items, metadata: this.hasNextListPage(html, page) ? { page: page + 1 } : undefined };
    }

    // Carrusel "Editor's choice" de la portada (data-slide)
    private async getEditorsChoice(): Promise<DiscoverSectionItem[]> {
        const $ = cheerio.load(await this.fetchText(`${WEB_URL}/`));
        const items: DiscoverSectionItem[] = [];
        const seen = new Set<string>();

        $("[data-slide]").each((_i, el) => {
            const slide = $(el);
            const mangaId = this.slugFrom(slide.find('a[href*="/comic/"]').first().attr("href"), "comic");
            if (!mangaId || seen.has(mangaId)) return;
            const heading = slide.find("h2").first();
            const title = (heading.attr("title") || heading.text()).trim();
            if (!title) return;
            const imageUrl = this.absolute(slide.find("img").first().attr("src")) || FALLBACK_COVER;
            const summary = slide.find("p").first().text().trim() || undefined;
            const genres = slide
                .find("span.rounded-full")
                .map((_j, g) => $(g).text().trim())
                .get()
                .filter((g: string) => g.length > 0 && !g.includes("★"));

            seen.add(mangaId);
            items.push({
                type: "featuredCarouselItem",
                mangaId,
                imageUrl,
                title,
                supertitle: genres.slice(0, 3).join(" · ") || undefined,
                summary,
                contentRating: ContentRating.MATURE,
            });
        });
        return items;
    }

    // Géneros del formulario de filtros del listado (input name="genres[]")
    private async getGenres(): Promise<DiscoverSectionItem[]> {
        const $ = cheerio.load(await this.fetchText(`${WEB_URL}/comic/`));
        const items: DiscoverSectionItem[] = [];
        $('input[name="genres[]"]').each((_i, el) => {
            const slug = $(el).attr("value") || "";
            const name = $(el).parent().text().replace(/\s+/g, " ").trim() || slug;
            if (!slug) return;
            items.push({
                type: "genresCarouselItem",
                searchQuery: { title: "", metadata: { genre: slug } },
                name,
                contentRating: ContentRating.MATURE,
            });
        });
        return items;
    }
}

export const RinkoComics = new RinkoComicsExtension();
