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
import { encodeUrl, fallbackCover, HostPolicy, HttpStatusError, isOk } from "../shared/net";

// URLs base — frontend Nuxt con su API en el mismo origen.
// Nov 2026: panel.olympusxyz.com dejó de existir (NXDOMAIN); los capítulos
// se sirven ahora desde /api/series/<slug>/chapters del propio sitio.
const WEB_URL = "https://olympusxyz.com";
const API_URL = `${WEB_URL}/api`;
const FALLBACK_COVER = fallbackCover("Olympus");
// Sitio/API y CDN de portadas y páginas (img.imolbl1.site): únicos hosts que
// reciben Referer/Origin.
const HOSTS = new HostPolicy(["olympusxyz.com", "imolbl1.site"]);

// Caché del catálogo completo (/api/series/list, ~850 items) para búsqueda client-side
const LIST_CACHE_TTL = 300_000; // 5 min
const SEARCH_PAGE_SIZE = 100;
// Tope de páginas de capítulos (40/página → 2000 capítulos)
const MAX_CHAPTER_PAGES = 50;

// Olympus cambia cada pocos días el slug de muchas series (termina en -AAAAMMDD-HHMMSSmmm) y su
// API solo responde al slug vigente: con el anterior da 404. Lo único que no cambia es el id
// numérico de la serie. Aquí se guarda, por cada mangaId que la app conoce (el slug que tenía
// la serie cuando se abrió por primera vez), ese id y el último slug que respondió.
const SLUGS_STATE_KEY = "olympus.slugs";
const SERIES_GONE = "Olympus cambió la dirección de esta serie o la eliminó. Búscala otra vez en Olympus.";
const CHAPTER_GONE = "Este capítulo ya no está disponible en Olympus";

type SeriesRef = { id: number; slug: string };

interface OlympusMetadata {
    page?: number;
}

class OlympusInterceptor extends PaperbackInterceptor {
    override async interceptRequest(request: Request): Promise<Request> {
        request.headers = {
            ...request.headers,
            ...(HOSTS.isOwn(request.url) ? { referer: `${WEB_URL}/`, origin: WEB_URL } : {}),
            "user-agent": await Application.getDefaultUserAgent(),
            accept: "application/json, text/plain, */*",
        };
        return request;
    }

    override async interceptResponse(
        _request: Request,
        _response: Response,
        data: ArrayBuffer,
    ): Promise<ArrayBuffer> {
        return data;
    }
}

type OlympusImplementation = Extension &
    SearchResultsProviding &
    MangaProviding &
    ChapterProviding &
    DiscoverSectionProviding;

export class OlympusExtension implements OlympusImplementation {
    requestManager = new OlympusInterceptor("main");
    globalRateLimiter = new BasicRateLimiter("rateLimiter", {
        numberOfRequests: 3,
        bufferInterval: 1,
        ignoreImages: true,
    });

    private listCache: { data: any[]; expiry: number } | undefined;
    // slug de serie → (id de capítulo → número/"name"). Nov 2026: el lector
    // (/api/capitulo/<slug>/<n>) se direcciona por número, no por id; el chapterId
    // sigue siendo el id numérico para no perder el progreso de lectura guardado.
    private chapterNames = new Map<string, Map<string, string>>();
    // mangaId → id numérico de la serie y slug vigente (persistido en SLUGS_STATE_KEY)
    private slugBook: Map<string, SeriesRef> | undefined;
    // id numérico de la serie → mangaId con el que la app la tiene guardada
    private savedAs = new Map<number, string>();

    async initialise(): Promise<void> {
        this.requestManager.registerInterceptor();
        this.globalRateLimiter.registerInterceptor();
    }

    // ---- fetch helpers ----

    private async fetchJson<T = any>(url: string): Promise<T> {
        const [response, data] = await Application.scheduleRequest({ url, method: "GET" });
        if (!isOk(response.status)) {
            throw new HttpStatusError(response.status, url, `La petición falló (${response.status}): ${url}`);
        }
        return JSON.parse(Application.arrayBufferToUTF8String(data)) as T;
    }

    // Catálogo completo (con caché): [{id, name, slug, cover, type}]
    private async getFullList(): Promise<any[]> {
        const now = Date.now();
        if (this.listCache && this.listCache.expiry > now) return this.listCache.data;

        const json = await this.fetchJson<any>(`${API_URL}/series/list`);
        const arr: any[] = Array.isArray(json?.data) ? json.data : Array.isArray(json) ? json : [];
        this.listCache = { data: arr, expiry: now + LIST_CACHE_TTL };
        return arr;
    }

    // ---- utils ----

    // Normaliza para búsqueda sin acentos ni mayúsculas
    private normalize(text: string): string {
        return (text || "")
            .toLowerCase()
            .normalize("NFD")
            .replace(/[\u0300-\u036f]/g, "");
    }

    private toSafeId(id: string): string {
        return id.replace(/[^A-Za-z0-9._\-@()[\]%?#+=/&:]/g, (c) => {
            const enc = encodeURIComponent(c);
            if (enc !== c) return enc;
            return "%" + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0");
        });
    }

    // Desde dic 2026 la API da las portadas como ruta del propio sitio ("/img/240/...").
    private coverUrl(cover: unknown): string {
        const url = typeof cover === "string" ? cover.trim() : "";
        if (url.startsWith("https://")) return url;
        return /^\/[^/]/.test(url) ? `${WEB_URL}${url}` : FALLBACK_COVER;
    }

    private mapStatus(statusName: string): string {
        const s = this.normalize(statusName);
        if (s.includes("finalizado") || s.includes("completado")) return "Completed";
        if (s.includes("pausado") || s.includes("pausa")) return "Hiatus";
        if (s.includes("cancelado") || s.includes("abandonado") || s.includes("dropeado")) return "Cancelled";
        return "Ongoing"; // "Activo"
    }

    // ---- slugs que cambian ----

    private book(): Map<string, SeriesRef> {
        if (this.slugBook) return this.slugBook;
        const book = new Map<string, SeriesRef>();
        try {
            const saved: unknown = JSON.parse(String(Application.getState(SLUGS_STATE_KEY) ?? "[]"));
            for (const entry of Array.isArray(saved) ? saved : []) {
                const [mangaId, id, slug] = Array.isArray(entry) ? entry : [];
                if (typeof mangaId !== "string" || typeof id !== "number" || typeof slug !== "string") continue;
                book.set(mangaId, { id, slug });
                this.savedAs.set(id, mangaId);
            }
        } catch {
            // estado ilegible: se empieza de cero
        }
        this.slugBook = book;
        return book;
    }

    private currentSlug(mangaId: string): string {
        return this.book().get(mangaId)?.slug ?? mangaId;
    }

    private remember(mangaId: string, id: unknown, slug: string): void {
        if (typeof id !== "number" || !slug) return;
        const book = this.book();
        const known = book.get(mangaId);
        if (known?.id === id && known.slug === slug && this.savedAs.get(id) === mangaId) return;
        // Al final de la lista: si la app guarda la misma serie con dos slugs, vale el último que usó.
        book.delete(mangaId);
        book.set(mangaId, { id, slug });
        this.savedAs.set(id, mangaId);
        const entries = Array.from(book, ([key, ref]) => [key, ref.id, ref.slug]);
        Application.setState(JSON.stringify(entries), SLUGS_STATE_KEY);
    }

    private slugBase(slug: string): string {
        return slug.replace(/-\d{8}-\d{6,}$/, "");
    }

    // Slug vigente de una serie cuyo slug dejó de responder; undefined si no se encuentra otro.
    // Se busca en el catálogo por id numérico y, si aún no se conoce, por el slug sin su fecha.
    private async relocate(mangaId: string, tried: string): Promise<string | undefined> {
        let cached = this.listCache !== undefined && this.listCache.expiry > Date.now();
        for (;;) {
            const list = await this.getFullList();
            const comics = list.filter((s) => s?.type === "comic" && typeof s?.slug === "string");
            const id = this.book().get(mangaId)?.id;
            const base = this.slugBase(mangaId);
            const sameName = comics.filter((s) => this.slugBase(this.toSafeId(s.slug)) === base);
            const hit =
                (id === undefined ? undefined : comics.find((s) => s.id === id)) ??
                (sameName.length === 1 ? sameName[0] : undefined);
            const slug = hit ? this.toSafeId(hit.slug) : "";
            if (slug && slug !== tried) {
                this.remember(mangaId, hit.id, slug);
                return slug;
            }
            if (!cached) return undefined;
            this.listCache = undefined; // el catálogo en caché puede ser anterior al cambio de slug
            cached = false;
        }
    }

    // GET a una ruta que lleva el slug de la serie. Si da 404 se busca el slug vigente y se
    // reintenta, hasta dos veces: el primero puede salir de un catálogo en caché anterior al
    // último cambio. `gone` es el mensaje cuando tampoco así existe.
    private async fetchSeries<T = any>(mangaId: string, url: (slug: string) => string, gone: string): Promise<T> {
        let slug = this.currentSlug(mangaId);
        for (let moves = 0; ; moves++) {
            try {
                return await this.fetchJson<T>(url(slug));
            } catch (error) {
                if (!(error instanceof HttpStatusError) || error.status !== 404) throw error;
                const moved = moves < 2 ? await this.relocate(mangaId, slug) : undefined;
                if (!moved) throw new Error(gone);
                slug = moved;
            }
        }
    }

    // mangaId de un ítem de un listado: su slug, salvo que la app ya tenga esa serie guardada
    // con un slug anterior (con el nuevo la mostraría como otra serie, fuera de la biblioteca).
    private mangaIdOf(item: any): string {
        const slug = this.toSafeId(String(item?.slug ?? ""));
        if (!slug) return "";
        this.book();
        return (item?.type !== "novel" && this.savedAs.get(item?.id)) || slug;
    }

    // ---- manga details ----

    async getMangaDetails(mangaId: string): Promise<SourceManga> {
        const json = await this.fetchSeries<any>(mangaId, (slug) => `${API_URL}/series/${slug}`, SERIES_GONE);
        const d = json?.data ?? json;
        const slug = d?.slug ? this.toSafeId(String(d.slug)) : this.currentSlug(mangaId);
        this.remember(mangaId, d?.id, slug);

        const tags: Tag[] = [];
        for (const g of d?.genres ?? []) {
            const label = (g?.name ?? "").trim();
            if (label) tags.push({ id: this.normalize(label).replace(/\s+/g, "-"), title: label });
        }
        const tagGroups: TagSection[] = [];
        if (tags.length > 0) tagGroups.push({ id: "genres", title: "Géneros", tags });

        let rating: number | undefined;
        const rawRating = parseFloat(String(d?.rating ?? ""));
        if (!isNaN(rawRating) && rawRating > 0) rating = rawRating > 5 ? rawRating / 2 : rawRating;

        return {
            mangaId,
            mangaInfo: {
                primaryTitle: (d?.name ?? mangaId).trim(),
                secondaryTitles: [],
                thumbnailUrl: this.coverUrl(d?.cover),
                synopsis: (d?.summary ?? "").trim() || "Sin descripción disponible.",
                contentRating: ContentRating.MATURE,
                status: this.mapStatus(d?.status?.name ?? ""),
                author: d?.team?.name?.trim() || undefined,
                rating,
                tagGroups,
                shareUrl: `${WEB_URL}/series/comic-${slug}`,
            },
        };
    }

    // ---- chapters ----

    // Lista cruda de capítulos de la API (paginada, 40 por página); rellena chapterNames.
    private async fetchChapterList(mangaId: string): Promise<any[]> {
        const list: any[] = [];
        const names = new Map<string, string>();
        let page = 1;
        let lastPage = 1;

        do {
            const query = `chapters?page=${page}&direction=desc&type=comic`;
            const url = (slug: string) => `${API_URL}/series/${slug}/${query}`;
            const json = await this.fetchSeries<any>(mangaId, url, SERIES_GONE);
            lastPage = Math.min(json?.meta?.last_page ?? 1, MAX_CHAPTER_PAGES);
            for (const ch of json?.data ?? []) {
                list.push(ch);
                if (ch?.id != null && ch?.name != null) names.set(String(ch.id), String(ch.name));
            }
            page++;
        } while (page <= lastPage);

        this.chapterNames.set(mangaId, names);
        return list;
    }

    async getChapters(sourceManga: SourceManga): Promise<Chapter[]> {
        const chapters: Chapter[] = [];
        const seen = new Set<string>();

        for (const ch of await this.fetchChapterList(sourceManga.mangaId)) {
            const chapterId = String(ch?.id ?? "");
            if (!chapterId || seen.has(chapterId)) continue;
            seen.add(chapterId);

            chapters.push({
                chapterId,
                sourceManga,
                title: ch?.title ? String(ch.title).trim() : undefined,
                chapNum: parseFloat(String(ch?.name)) || 0,
                publishDate: ch?.published_at ? new Date(ch.published_at) : undefined,
                langCode: "es",
            });
        }

        chapters.sort((a, b) => b.chapNum - a.chapNum);
        return chapters;
    }

    async getChapterDetails(chapter: Chapter): Promise<ChapterDetails> {
        const mangaId = chapter.sourceManga.mangaId;
        let name = this.chapterNames.get(mangaId)?.get(chapter.chapterId);
        if (name === undefined) {
            // Capítulo abierto desde la biblioteca sin listar antes en esta sesión
            await this.fetchChapterList(mangaId);
            name = this.chapterNames.get(mangaId)?.get(chapter.chapterId);
        }
        if (name === undefined) throw new Error(CHAPTER_GONE);

        const path = `${encodeURIComponent(name)}?type=comic`;
        const url = (slug: string) => `${API_URL}/capitulo/${slug}/${path}`;
        const json = await this.fetchSeries<any>(mangaId, url, CHAPTER_GONE);
        const raw: string[] = json?.chapter?.pages ?? json?.data?.chapter?.pages ?? [];
        // Solo se aceptan URLs https. Los nombres de archivo traen espacios y acentos, unas veces
        // ya codificados y otras no.
        const pages = raw.filter((p) => typeof p === "string" && p.startsWith("https://")).map(encodeUrl);
        if (pages.length === 0) {
            throw new Error("No se encontraron páginas en este capítulo (puede que el sitio haya cambiado)");
        }

        return { id: chapter.chapterId, mangaId: chapter.sourceManga.mangaId, pages };
    }

    // ---- search (client-side sobre el catálogo completo) ----

    // Solo letras y cifras: "Pick me up Gacha" tiene que encontrar "Pick me up, Gacha Infinito",
    // y un espacio al final (lo deja el teclado al autocompletar) no cuenta.
    private searchKey(text: string): string {
        return this.normalize(text)
            .replace(/[^\p{L}\p{N}]+/gu, " ")
            .trim();
    }

    async getSearchResults(
        query: SearchQuery<Metadata>,
        metadata: Metadata | undefined,
    ): Promise<PagedResults<SearchResultItem>> {
        const page = (metadata as OlympusMetadata | undefined)?.page ?? 0;
        const term = this.searchKey(query.title ?? "");
        // Solo signos ("!!!"): no es una búsqueda vacía, que devuelve el catálogo entero
        if (!term && query.title?.trim()) return { items: [], metadata: undefined };
        const list = await this.getFullList();

        const items: SearchResultItem[] = [];
        const seen = new Set<string>();
        for (const s of list) {
            if (s?.type !== "comic") continue; // las novelas no son leíbles como imágenes
            if (term && !this.searchKey(s?.name ?? "").includes(term)) continue;
            const mangaId = this.mangaIdOf(s);
            if (!mangaId || seen.has(mangaId)) continue;
            seen.add(mangaId);
            items.push({
                mangaId,
                title: (s?.name ?? "").trim(),
                imageUrl: this.coverUrl(s?.cover),
                // Sin contentRating explícito la app trata el ítem como "Unknown"
                // y difumina la portada con una "U"; se declara siempre.
                contentRating: ContentRating.MATURE,
            });
        }

        const start = page * SEARCH_PAGE_SIZE;
        const end = start + SEARCH_PAGE_SIZE;
        return { items: items.slice(start, end), metadata: end < items.length ? { page: page + 1 } : undefined };
    }

    // ---- discover ----

    async getDiscoverSections(): Promise<DiscoverSection[]> {
        return [
            { id: "populares", title: "Populares", type: DiscoverSectionType.featured },
            { id: "nuevos_caps", title: "Nuevos capítulos", type: DiscoverSectionType.simpleCarousel },
            { id: "series", title: "Todas las series", type: DiscoverSectionType.simpleCarousel },
        ];
    }

    async getDiscoverSectionItems(
        section: DiscoverSection,
        metadata: Metadata | undefined,
    ): Promise<PagedResults<DiscoverSectionItem>> {
        if (section.id === "series") {
            // Listado paginado del catálogo (15/página)
            const page = (metadata as OlympusMetadata | undefined)?.page ?? 1;
            const json = await this.fetchJson<any>(`${API_URL}/series?page=${page}`);
            const s = json?.data?.series;
            const items: DiscoverSectionItem[] = (s?.data ?? [])
                .filter((x: any) => x?.type === "comic")
                .map((x: any) => ({
                    type: "simpleCarouselItem" as const,
                    mangaId: this.mangaIdOf(x),
                    imageUrl: this.coverUrl(x?.cover),
                    title: (x?.name ?? "").trim(),
                    contentRating: ContentRating.MATURE,
                }))
                .filter((x: DiscoverSectionItem & { mangaId: string }) => x.mangaId);
            const hasNext = (s?.current_page ?? 1) < (s?.last_page ?? 1);
            return { items, metadata: hasNext ? { page: page + 1 } : undefined };
        }

        // Secciones del homepage
        const json = await this.fetchJson<any>(`${API_URL}/homepage`);
        const d = json?.data ?? json ?? {};

        if (section.id === "populares") {
            // popular_comics puede venir serializado como string JSON
            let pop: any = d.popular_comics;
            if (typeof pop === "string") {
                try { pop = JSON.parse(pop); } catch { pop = []; }
            }
            const items: DiscoverSectionItem[] = (Array.isArray(pop) ? pop : [])
                .filter((x: any) => x?.type === "comic" && x?.slug)
                .map((x: any) => ({
                    type: "featuredCarouselItem" as const,
                    mangaId: this.mangaIdOf(x),
                    imageUrl: this.coverUrl(x?.cover),
                    title: (x?.name ?? "").trim(),
                    contentRating: ContentRating.MATURE,
                }));
            return { items, metadata: undefined };
        }

        // nuevos_caps
        const items: DiscoverSectionItem[] = (Array.isArray(d.new_chapters) ? d.new_chapters : [])
            .filter((x: any) => x?.slug)
            .map((x: any) => {
                const lastCh = x?.last_chapters?.[0];
                return {
                    type: "simpleCarouselItem" as const,
                    mangaId: this.mangaIdOf(x),
                    imageUrl: this.coverUrl(x?.cover),
                    title: (x?.name ?? "").trim(),
                    subtitle: lastCh?.name ? `Cap. ${lastCh.name}` : undefined,
                    contentRating: ContentRating.MATURE,
                };
            });
        return { items, metadata: undefined };
    }
}

export const Olympus = new OlympusExtension();
