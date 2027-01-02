import {
    BasicRateLimiter,
    Chapter,
    ChapterDetails,
    ChapterProviding,
    ContentRating,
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

import { AdultLookup } from "../shared/adult";
import { fallbackCover, HostPolicy, HttpStatusError, isCloudflareChallenge, isOk } from "../shared/net";
import { readerPages } from "../shared/reader";
import { ShieldCookies, siteRequestHeaders } from "../shared/shield";

// URLs base
const WEB_URL = "https://hivetoons.org";
const API_URL = "https://api.hivetoons.org";
const STORAGE_HOST = "storage.hivetoon.com";
const FALLBACK_COVER = fallbackCover("HiveToons");
// Hosts propios (web, API y CDN de imágenes): los únicos que reciben referer/origin.
const HOSTS = new HostPolicy(["hivetoons.org", "hivetoon.com"]);
// Escudo anti-bots del sitio (vShield): cookies y reintentos, ver shared/shield.ts.
// La cookie se pide con una URL ligera del sitio que el escudo también cubre.
const SHIELD = new ShieldCookies(HOSTS, { source: "HiveToons", primeUrl: `${WEB_URL}/robots.txt` });

// Caché del HTML de /series/{slug} y del home (varias llamadas seguidas lo reutilizan)
const PAGE_CACHE_TTL = 60_000;
const PAGE_CACHE_MAX = 30;

// Secciones del home: clave del estado embebido → sección de discover.
// `todayPosts` viene envuelto en {data:{posts:[...]}}, el resto son arrays.
const HOME_SECTIONS: { key: string; title: string; type: DiscoverSectionType }[] = [
    { key: "combinedSliderPosts", title: "Featured", type: DiscoverSectionType.featured },
    { key: "todayPosts", title: "Popular Today", type: DiscoverSectionType.prominentCarousel },
    { key: "latestMangaPosts", title: "Latest Releases", type: DiscoverSectionType.simpleCarousel },
    { key: "weeklyPosts", title: "Popular This Week", type: DiscoverSectionType.simpleCarousel },
    { key: "monthlyPosts", title: "Popular This Month", type: DiscoverSectionType.simpleCarousel },
];
// Otras claves del estado que delimitan el final de una sección
// (firstHeroImageSrc va justo después del slider, que es la última).
const HOME_OTHER_KEYS = ["latestNovelPosts", "publishedCollections", "firstHeroImageSrc"];
// Sección servida por la API (orden por visitas totales), no por el estado del home.
const MOST_VIEWED_ID = "mostViewed";
const MOST_VIEWED_PER_PAGE = 30;
const SEARCH_PER_PAGE = 30;

// --- NSFW (+18) setting ---
// Series are flagged via genres (Adult / Mature / Ecchi...). Defaults to the
// app profile's adult-content preference; overridable in the extension settings.
const NSFW_STATE_KEY = "hivetoons.showNsfw";
const ADULT_GENRE_RE = /adult|mature|ecchi|smut|hentai|nsfw/i;

function getShowNsfw(): boolean {
    const v = Application.getState(NSFW_STATE_KEY);
    if (typeof v === "boolean") return v;
    try {
        return typeof Application.filterAdultTitles === "boolean" ? !Application.filterAdultTitles : true;
    } catch {
        return true;
    }
}

class HiveToonsSettingsForm extends Form {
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
                    id: "content",
                    footer: "Hides series tagged with adult genres (Adult, Mature, Ecchi...) from search and the discover sections.",
                },
                [
                    ToggleRow("show_nsfw", {
                        title: "Show NSFW content (18+)",
                        value: this.showNsfw,
                        onValueChange: Application.Selector<
                            HiveToonsSettingsForm,
                            (value: boolean) => Promise<void>
                        >(this, "updateShowNsfw"),
                    }),
                ],
            ),
        ];
    }
}

class HiveToonsInterceptor extends PaperbackInterceptor {
    override async interceptRequest(request: Request): Promise<Request> {
        // A un host ajeno no se le dice desde qué sitio llega la petición, tampoco cuando es
        // el destino de una redirección (que hereda las cabeceras de la petición original).
        request.headers = siteRequestHeaders(
            request,
            HOSTS.isOwn(request.url),
            { referer: `${WEB_URL}/`, origin: WEB_URL },
            { "user-agent": await Application.getDefaultUserAgent(), accept: "*/*" },
        );
        // Añade la cookie del escudo a los hosts propios y se la quita a los ajenos.
        return SHIELD.apply(request);
    }

    override async interceptResponse(
        request: Request,
        response: Response,
        data: ArrayBuffer,
    ): Promise<ArrayBuffer> {
        SHIELD.onResponse(request, response);
        return data;
    }
}

type HiveToonsImplementation = Extension &
    SearchResultsProviding &
    MangaProviding &
    ChapterProviding &
    DiscoverSectionProviding &
    SettingsFormProviding;

// Capítulo tal como lo devuelve /api/chapters?postId=N
type ApiChapter = {
    id?: number;
    slug?: string;
    number?: number | string;
    title?: string | null;
    createdAt?: string;
    isLocked?: boolean;
    isAccessible?: boolean;
};

// isAdult undefined: el home no dice los géneros de la serie (ver parseHomeSection).
type HomeTile = { mangaId: string; title: string; imageUrl: string; isAdult: boolean | undefined };

export class HiveToonsExtension implements HiveToonsImplementation {
    requestManager = new HiveToonsInterceptor("main");
    globalRateLimiter = new BasicRateLimiter("rateLimiter", {
        numberOfRequests: 3,
        bufferInterval: 1,
        ignoreImages: true,
    });

    private pageCache = new Map<string, { data: string; expiry: number }>();
    // Descargas de página en curso: varias secciones del home se piden a la vez.
    private pagePending = new Map<string, Promise<string>>();
    private adultLookup = new AdultLookup(async (params) => {
        const json = await this.fetchJson<{ posts?: any[] }>(`${API_URL}/api/query?${params}`);
        if (!Array.isArray(json?.posts)) throw new Error("HiveToons: unexpected series list response");
        return json.posts.map((p) => ({ mangaId: this.toSafeId(String(p?.slug)), isAdult: this.postIsAdult(p) }));
    });

    async initialise(): Promise<void> {
        this.requestManager.registerInterceptor();
        this.globalRateLimiter.registerInterceptor();
        // El escudo responde 307 a la misma URL con una cookie nueva: hay que reenviarla
        // al seguir la redirección. Si la app no admite el manejador, SHIELD.fetch lo dice.
        try {
            Application.setRedirectHandler(
                Application.Selector(this as HiveToonsExtension, "handleRedirect"),
            );
        } catch {
            // Sin manejador las páginas en caché siguen cargando; el resto da un error claro.
        }
    }

    async handleRedirect(proposedRequest: Request, redirectedResponse: Response): Promise<Request | undefined> {
        if (!SHIELD.onRedirect(proposedRequest, redirectedResponse)) return undefined;
        // La petición redirigida no pasa por los interceptores: mismas cabeceras y la cookie nueva.
        return this.requestManager.interceptRequest(proposedRequest);
    }

    async getSettingsForm(): Promise<Form> {
        return new HiveToonsSettingsForm();
    }

    // ---- fetch helpers ----

    // El escudo (redirecciones, cookie de la API, 429) lo resuelve SHIELD.fetch con reintentos acotados.
    private async fetchText(url: string): Promise<string> {
        const [response, data] = await SHIELD.fetch(url);
        const body = Application.arrayBufferToUTF8String(data);
        // La fuente no ofrece el bypass de Cloudflare: el desafío sólo cambia el mensaje.
        if (HOSTS.isOwn(url) && isCloudflareChallenge(response, body)) {
            throw new HttpStatusError(response.status, url, `Cloudflare is blocking HiveToons (HTTP ${response.status}): ${url}`);
        }
        if (!isOk(response.status)) {
            throw new HttpStatusError(response.status, url, `HiveToons request failed (HTTP ${response.status}): ${url}`);
        }
        return body;
    }

    private async fetchJson<T>(url: string): Promise<T> {
        const text = await this.fetchText(url);
        try {
            return JSON.parse(text) as T;
        } catch {
            throw new Error(`HiveToons returned invalid JSON: ${url}`);
        }
    }

    // HTML de una página con el estado embebido ya normalizado (ver stripRefs).
    private async getPageState(path: string): Promise<string> {
        const cached = this.pageCache.get(path);
        if (cached && cached.expiry > Date.now()) return cached.data;

        // Quien pide la misma página mientras se descarga espera esa descarga: una ráfaga
        // de peticiones iguales es justo lo que el escudo del sitio castiga con un 429.
        let pending = this.pagePending.get(path);
        if (!pending) {
            pending = this.loadPageState(path).finally(() => this.pagePending.delete(path));
            this.pagePending.set(path, pending);
        }
        return pending;
    }

    private async loadPageState(path: string): Promise<string> {
        const data = this.stripRefs(await this.fetchText(`${WEB_URL}${path}`));
        if (this.pageCache.size >= PAGE_CACHE_MAX) this.pageCache.clear();
        this.pageCache.set(path, { data, expiry: Date.now() + PAGE_CACHE_TTL });
        return data;
    }

    // Página de la serie con su post ya localizado.
    private async getSeriesPage(mangaId: string): Promise<{ data: string; id: number; block: string }> {
        const path = `/series/${mangaId}`;
        const data = await this.getPageState(path);
        const { id, block } = this.findSeriesPost(data, mangaId);
        if (!id) {
            // Un 200 sin la serie no es su página: fuera de la caché, para que el reintento la pida de nuevo.
            this.pageCache.delete(path);
            throw new Error("HiveToons: the series page did not load as expected, try again later");
        }
        return { data, id, block };
    }

    // ---- utils ----

    // El sitio embebe su estado como un objeto JS serializado con Seroval:
    // claves sin comillas, `!0`/`!1` como booleanos y una asignación de
    // referencia `$R[n]=` delante de cada objeto/array. Quitándolas queda un
    // literal plano donde `key:"valor"` y `key:[...]` se extraen con regex.
    private stripRefs(html: string): string {
        return html.replace(/\$R\[\d+\]=/g, "");
    }

    // Cadenas del estado: escapes JS (Seroval emite `<` como \x3C) y, después,
    // entidades HTML que vengan del propio contenido.
    private decodeString(text: string): string {
        return this.decodeEntities(this.unescapeJs(text));
    }

    // Solo los escapes JS (x/u/n...), sin tocar entidades HTML.
    private unescapeJs(text: string): string {
        return (text || "").replace(
            /\\(u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|[\s\S])/g,
            (_m, esc: string) => {
                if (esc[0] === "u") return String.fromCodePoint(parseInt(esc.replace(/[u{}]/g, ""), 16));
                if (esc[0] === "x") return String.fromCharCode(parseInt(esc.slice(1), 16));
                if (esc === "n") return "\n";
                if (esc === "r") return "";
                if (esc === "t") return " ";
                return esc;
            },
        );
    }

    private decodeEntities(text: string): string {
        return (text || "")
            .replace(/&#x([0-9a-fA-F]+);/g, (_m, h: string) => String.fromCodePoint(parseInt(h, 16)))
            .replace(/&#(\d+);/g, (_m, d: string) => String.fromCodePoint(parseInt(d, 10)))
            .replace(/&quot;/g, '"')
            .replace(/&apos;/g, "'")
            .replace(/&nbsp;/g, " ")
            .replace(/&lt;/g, "<")
            .replace(/&gt;/g, ">")
            .replace(/&amp;/g, "&");
    }

    // postContent es HTML enriquecido (<p>, <br>, <strong>...); se aplana a
    // texto conservando los saltos de párrafo.
    private htmlToText(html: string): string {
        return html
            .replace(/<br\s*\/?>/gi, "\n")
            .replace(/<\/p\s*>/gi, "\n\n")
            .replace(/<\/?[a-z][^>]*>/gi, "")
            .replace(/[ \t]+\n/g, "\n")
            .replace(/\n{3,}/g, "\n\n")
            .trim();
    }

    // Primer `key:"valor"` dentro de un bloque del estado (ya sin $R[n]=).
    // raw=true deja las entidades HTML sin decodificar (para pasar antes por htmlToText).
    private strField(block: string, key: string, raw = false): string | undefined {
        const m = new RegExp(`[{,]${key}:"((?:\\\\.|[^"\\\\])*)"`).exec(block);
        if (!m) return undefined;
        return raw ? this.unescapeJs(m[1] ?? "") : this.decodeString(m[1] ?? "");
    }

    private numField(block: string, key: string): number | undefined {
        const m = new RegExp(`[{,]${key}:(-?[\\d.]+)`).exec(block);
        const n = m ? parseFloat(m[1] ?? "") : NaN;
        return Number.isFinite(n) ? n : undefined;
    }

    // Nombres del primer `genres:[{id:N,name:"..."},...]` del bloque.
    private genreNames(block: string): string[] {
        const start = block.indexOf("genres:[");
        if (start === -1) return [];
        const end = block.indexOf("]", start);
        const list = block.slice(start, end === -1 ? start + 3000 : end);
        const names: string[] = [];
        const re = /name:"((?:\\.|[^"\\])*)"/g;
        let m: RegExpExecArray | null;
        while ((m = re.exec(list)) !== null) {
            const label = this.decodeString(m[1] ?? "").trim();
            if (label) names.push(label);
            if (names.length >= 25) break;
        }
        return names;
    }

    private mapStatus(statusText: string): string {
        const s = (statusText || "").toUpperCase();
        if (s.includes("COMPLETED") || s.includes("ENDED") || s.includes("FINISHED")) return "Completed";
        if (s.includes("HIATUS") || s.includes("PAUSED")) return "Hiatus";
        if (s.includes("CANCEL") || s.includes("DROPPED")) return "Cancelled";
        return "Ongoing";
    }

    // Los IDs en 0.9 solo admiten alfanuméricos y `._-@()[]%?#+=/&:`. Algunos slugs
    // traen apóstrofes (barbarian's-adventure...) → se percent-encodean (%27). El
    // sitio acepta el slug encodeado en la URL, así que no hace falta decodificar.
    private toSafeId(id: string): string {
        return id.replace(/[^A-Za-z0-9._\-@()[\]%?#+=/&:]/g, (c) => {
            const enc = encodeURIComponent(c);
            if (enc !== c) return enc;
            return "%" + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0");
        });
    }

    private slugFromId(mangaId: string): string {
        try {
            return decodeURIComponent(mangaId);
        } catch {
            return mangaId;
        }
    }

    private escapeRegExp(s: string): string {
        return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }

    // Bloque `post:{id:N,slug:"<slug>",...}` de la serie dentro del estado.
    // Devuelve el id numérico del post (necesario para /api/chapters) y el bloque.
    private findSeriesPost(data: string, mangaId: string): { id?: number; block: string } {
        const slug = this.escapeRegExp(this.slugFromId(mangaId));
        let m = new RegExp(`post:\\{id:(\\d+),slug:"${slug}"`, "i").exec(data);
        if (!m) m = /post:\{id:(\d+),slug:"/.exec(data);
        if (!m) return { block: "" };

        const start = m.index;
        // El objeto de la serie termina donde empieza la lista inicial de capítulos.
        let end = data.indexOf(",initialChapters:", start);
        if (end === -1 || end - start > 60_000) end = Math.min(data.length, start + 60_000);
        return { id: parseInt(m[1] ?? "", 10) || undefined, block: data.slice(start, end) };
    }

    private isNovel(seriesType: unknown, novelFlag: unknown): boolean {
        return novelFlag === true || String(seriesType || "").toUpperCase() === "NOVEL";
    }

    private postIsAdult(post: any): boolean {
        return Array.isArray(post?.genres) && post.genres.some((g: any) => ADULT_GENRE_RE.test(g?.name || ""));
    }

    private searchItemFromPost(post: any): SearchResultItem | undefined {
        const id = post?.slug;
        const title = post?.postTitle;
        const image = post?.featuredImage || FALLBACK_COVER;
        if (!id || !title) return undefined;
        // Las novelas no se pueden leer con este lector de imágenes.
        if (this.isNovel(post?.seriesType, post?.isNovel)) return undefined;
        return {
            mangaId: this.toSafeId(id),
            title,
            imageUrl: image,
            // Sin contentRating explícito la app trata el ítem como "Unknown" y
            // difumina la portada con una "U"; se declara siempre.
            contentRating: this.postIsAdult(post) ? ContentRating.ADULT : ContentRating.MATURE,
        };
    }

    // ---- manga details ----

    async getMangaDetails(mangaId: string): Promise<SourceManga> {
        const { data, block } = await this.getSeriesPage(mangaId);
        const $ = cheerio.load(data);

        const title =
            this.strField(block, "postTitle")?.trim() ||
            $('meta[property="og:title"]').attr("content")?.trim() ||
            mangaId;

        const secondaryTitles = (this.strField(block, "alternativeTitles") || "")
            .split(/[,|;]/)
            .map((t) => t.trim())
            .filter((t) => t && t !== title);

        // Entidades al final: un "&lt;Titulo&gt;" escapado no debe tomarse por etiqueta.
        let synopsis = this.decodeEntities(this.htmlToText(this.strField(block, "postContent", true) || "")).trim();
        if (!synopsis) synopsis = this.decodeEntities(this.htmlToText($('meta[property="og:description"]').attr("content") || "")).trim();
        if (!synopsis) synopsis = "No description available.";

        // Portada: featuredImage del post; si no es https, primera imagen del storage del sitio y luego og:image.
        let image = this.strField(block, "featuredImage") || "";
        if (!image.startsWith("https://")) {
            const storageRe = new RegExp(`"(https://${STORAGE_HOST.replace(/\./g, "\\.")}/[^"]+)"`);
            image = this.decodeString(storageRe.exec(block)?.[1] ?? "");
        }
        if (!image.startsWith("https://")) image = $('meta[property="og:image"]').attr("content") || FALLBACK_COVER;

        const status = this.mapStatus(this.strField(block, "seriesStatus") || "");
        const author = this.strField(block, "author")?.trim() || undefined;
        const artist = this.strField(block, "artist")?.trim() || undefined;

        const avg = this.numField(block, "averageRating");
        const rating = avg !== undefined ? avg / 2 : undefined;

        const tags: Tag[] = this.genreNames(block).map((label) => ({
            id: label.toLowerCase().replace(/\s+/g, "-"),
            title: label,
        }));
        const seriesType = this.strField(block, "seriesType");
        if (seriesType) tags.push({ id: seriesType.toLowerCase(), title: seriesType });

        const tagGroups: TagSection[] = [];
        if (tags.length > 0) tagGroups.push({ id: "genres", title: "Géneros", tags });

        const isAdult = tags.some((t) => ADULT_GENRE_RE.test(t.title));

        return {
            mangaId,
            mangaInfo: {
                primaryTitle: title,
                secondaryTitles,
                thumbnailUrl: image,
                synopsis,
                contentRating: isAdult ? ContentRating.ADULT : ContentRating.MATURE,
                status,
                author,
                artist,
                rating,
                tagGroups,
                shareUrl: `${WEB_URL}/series/${mangaId}`,
            },
        };
    }

    // ---- chapters ----

    // Lista completa vía /api/chapters?postId=N. Por defecto devuelve todos los
    // capítulos; si alguna vez viniera recortada se sigue paginando con `skip`.
    private async fetchApiChapters(postId: number): Promise<ApiChapter[]> {
        const all: ApiChapter[] = [];
        for (let i = 0; i < 20; i++) {
            const skip = all.length > 0 ? `&skip=${all.length}` : "";
            const json = await this.fetchJson<{ post?: { chapters?: ApiChapter[] }; totalChapterCount?: number }>(
                `${API_URL}/api/chapters?postId=${postId}${skip}`,
            );
            const batch = json?.post?.chapters;
            if (!Array.isArray(batch)) throw new Error("HiveToons: unexpected chapter list response");
            if (batch.length === 0) break;
            all.push(...batch);
            const total = json?.totalChapterCount ?? 0;
            if (!total || all.length >= total) break;
        }
        return all;
    }

    async getChapters(sourceManga: SourceManga): Promise<Chapter[]> {
        const { id: postId } = await this.getSeriesPage(sourceManga.mangaId);

        const chapters: Chapter[] = [];
        const seen = new Set<string>();

        // Un fallo de la API se propaga: lo embebido en la página es parcial y no trae fechas.
        for (const ch of await this.fetchApiChapters(postId)) {
            const slug = ch.slug;
            if (!slug || seen.has(slug)) continue;
            // Capítulos de pago/bloqueados: el lector solo muestra la pantalla de compra.
            if (ch.isAccessible === false || ch.isLocked === true) continue;
            seen.add(slug);
            chapters.push({
                chapterId: slug,
                sourceManga,
                title: (ch.title || "").trim() || undefined,
                chapNum: parseFloat(String(ch.number ?? "")) || 0,
                publishDate: ch.createdAt ? new Date(ch.createdAt) : undefined,
                langCode: "en",
            });
        }

        chapters.sort((a, b) => b.chapNum - a.chapNum);
        return chapters;
    }

    async getChapterDetails(chapter: Chapter): Promise<ChapterDetails> {
        const url = `${WEB_URL}/series/${chapter.sourceManga.mangaId}/${chapter.chapterId}`;
        const $ = cheerio.load(await this.fetchText(url));

        const pages = readerPages($);
        // Un capítulo sin páginas se abriría en blanco: mejor un error que lo explique.
        if (pages.length === 0) {
            throw new Error(`HiveToons: no pages found for chapter ${chapter.chapterId} (it may be locked or the reader layout changed)`);
        }

        return { id: chapter.chapterId, mangaId: chapter.sourceManga.mangaId, pages };
    }

    // ---- search ----

    async getSearchResults(
        query: SearchQuery<Metadata>,
        metadata: Metadata | undefined,
    ): Promise<PagedResults<SearchResultItem>> {
        const page = (metadata as { page?: number } | undefined)?.page ?? 1;
        const term = encodeURIComponent(query.title ?? "");
        const json = await this.fetchJson<{ posts?: any[]; totalCount?: number }>(
            `${API_URL}/api/query?searchTerm=${term}&perPage=${SEARCH_PER_PAGE}&page=${page}`,
        );
        const posts = json?.posts ?? [];

        const showNsfw = getShowNsfw();
        const items: SearchResultItem[] = [];
        for (const post of posts) {
            if (!showNsfw && this.postIsAdult(post)) continue;
            const item = this.searchItemFromPost(post);
            if (item) items.push(item);
        }
        const hasNext = posts.length > 0 && page * SEARCH_PER_PAGE < (json?.totalCount ?? 0);
        return { items, metadata: hasNext ? { page: page + 1 } : undefined };
    }

    // ---- discover ----

    async getDiscoverSections(): Promise<DiscoverSection[]> {
        // El home puede traer secciones vacías (en Vortex, weeklyPosts/monthlyPosts
        // llegan como [] desde dic 2026): no se listan. Si el home no carga se
        // devuelven todas y el error aparecerá al pedir los ítems.
        let data = "";
        try {
            data = await this.getPageState("/");
        } catch {
            data = "";
        }
        const sections: DiscoverSection[] = HOME_SECTIONS
            .filter((s) => !data || this.parseHomeSection(data, s.key).length > 0)
            .map((s) => ({ id: s.key, title: s.title, type: s.type }));
        sections.push({ id: MOST_VIEWED_ID, title: "Most Viewed", type: DiscoverSectionType.simpleCarousel });
        return sections;
    }

    // Catálogo ordenado por visitas totales (/api/query), paginado.
    private async getMostViewed(metadata: Metadata | undefined): Promise<PagedResults<DiscoverSectionItem>> {
        const page = (metadata as { page?: number } | undefined)?.page ?? 1;
        const json = await this.fetchJson<{ posts?: any[]; totalCount?: number }>(
            `${API_URL}/api/query?perPage=${MOST_VIEWED_PER_PAGE}&page=${page}&orderBy=totalViews&orderDirection=desc`,
        );
        const posts = json?.posts ?? [];
        const showNsfw = getShowNsfw();
        const items: DiscoverSectionItem[] = [];
        for (const post of posts) {
            if (!showNsfw && this.postIsAdult(post)) continue;
            const item = this.searchItemFromPost(post);
            if (!item) continue;
            items.push({
                type: "simpleCarouselItem",
                mangaId: item.mangaId,
                imageUrl: item.imageUrl,
                title: item.title,
                contentRating: item.contentRating,
            });
        }
        const hasNext = posts.length > 0 && page * MOST_VIEWED_PER_PAGE < (json?.totalCount ?? 0);
        return { items, metadata: hasNext ? { page: page + 1 } : undefined };
    }

    async getDiscoverSectionItems(
        section: DiscoverSection,
        metadata: Metadata | undefined,
    ): Promise<PagedResults<DiscoverSectionItem>> {
        if (section.id === MOST_VIEWED_ID) return this.getMostViewed(metadata);

        const data = await this.getPageState("/");
        let tiles = this.parseHomeSection(data, section.id);
        if (!getShowNsfw()) {
            // Si se muestra lo +18 no se averigua: serían peticiones de más solo por la etiqueta.
            await this.adultLookup.fill(tiles);
            tiles = tiles.filter((t) => t.isAdult === false);
        }

        const items: DiscoverSectionItem[] = tiles.map((t) => {
            const base = {
                mangaId: t.mangaId,
                imageUrl: t.imageUrl,
                title: t.title,
                contentRating: t.isAdult ? ContentRating.ADULT : ContentRating.MATURE,
            };
            if (section.type === DiscoverSectionType.featured)
                return { type: "featuredCarouselItem", ...base };
            if (section.type === DiscoverSectionType.prominentCarousel)
                return { type: "prominentCarouselItem", ...base };
            return { type: "simpleCarouselItem", ...base };
        });

        return { items, metadata: undefined };
    }

    // Posts de una sección del home. Cada uno empieza por
    // {id:N,slug:"...",postTitle:"...",featuredImage:"...",...,genres:[...]}.
    private parseHomeSection(data: string, key: string): HomeTile[] {
        const startMatch = new RegExp(`[{,]${key}:`).exec(data);
        if (!startMatch) return [];
        const start = startMatch.index;

        let end = data.length;
        for (const other of [...HOME_SECTIONS.map((s) => s.key), ...HOME_OTHER_KEYS]) {
            if (other === key) continue;
            const om = new RegExp(`[{,]${other}:`).exec(data.slice(start + 1));
            if (om && start + 1 + om.index < end) end = start + 1 + om.index;
        }

        const seg = data.slice(start, end);
        const postRe = /\{id:(\d+),slug:"((?:\\.|[^"\\])*)",postTitle:"((?:\\.|[^"\\])*)"/g;
        const matches: { m: RegExpExecArray; index: number }[] = [];
        let m: RegExpExecArray | null;
        while ((m = postRe.exec(seg)) !== null) matches.push({ m, index: m.index });

        const out: HomeTile[] = [];
        const seen = new Set<string>();
        for (const [i, entry] of matches.entries()) {
            const cur = entry.m;
            const slug = this.toSafeId(this.decodeString(cur[2] ?? ""));
            const title = this.decodeString(cur[3] ?? "").trim();
            if (!slug || !title || seen.has(slug)) continue;

            // Bloque del post: hasta el siguiente post (los géneros van dentro).
            const block = seg.slice(entry.index, matches[i + 1]?.index ?? seg.length);
            // Las novelas no se pueden leer con este lector de imágenes.
            if (this.isNovel(this.strField(block, "seriesType"), /[{,]isNovel:!0/.test(block))) continue;
            seen.add(slug);

            const image = this.strField(block, "featuredImage") || "";
            const genres = this.genreNames(block);
            // En Popular Today y similares los géneros llegan sin nombre: genres:[{id:void 0,name:void 0,...
            const unnamed = genres.length === 0 && block.includes("genres:[{");
            out.push({
                mangaId: slug,
                title,
                imageUrl: image.startsWith("https://") ? image : FALLBACK_COVER,
                isAdult: unnamed ? undefined : genres.some((g) => ADULT_GENRE_RE.test(g)),
            });
        }
        return out;
    }
}

export const HiveToons = new HiveToonsExtension();
