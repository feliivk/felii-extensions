import {
    Source,
    Manga,
    Chapter,
    ChapterDetails,
    HomeSection,
    SearchRequest,
    PagedResults,
    SourceInfo,
    ContentRating,
    Request,
    Response,
    SourceIntents,
    HomeSectionType,
    MangaTile,
    Tag
} from '@paperback/types';

// URLs Base
// El backend dejó de servirse desde Railway (manhwawebbackend-production.up.railway.app)
// y ahora vive en api.manhwaweb.com. Mismos endpoints y mismo formato de respuesta.
const API_URL = "https://api.manhwaweb.com";
const WEB_URL = "https://manhwaweb.com";

// Constantes reutilizables
const FALLBACK_COVER = "https://placehold.co/400x600.png?text=No+Cover";
const USER_AGENT = "Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 Mobile/15E148 Safari/604.1";
const SEE_CACHE_TTL = 60_000; // 1 min
const SEE_CACHE_MAX = 50;

export const ManhwaWebInfo: SourceInfo = {
    version: '1.3.1',
    name: 'ManhwaWeb',
    icon: 'icon.png',
    author: 'Felii',
    authorWebsite: 'https://github.com/feliivk',
    description: 'Lectura directa desde ManhwaWeb con API rápida',
    contentRating: ContentRating.MATURE,
    websiteBaseURL: WEB_URL,
    intents: SourceIntents.MANGA_CHAPTERS | SourceIntents.HOMEPAGE_SECTIONS
};

// --- Tipos de la API ---
interface ApiCreator {
    name?: string;
}

interface ApiChapter {
    link?: string;
    // Capítulos sin versión en español traen solo el enlace al raw
    link_raw?: string;
    chapter?: string | number;
    create?: string | number;
    // Los capítulos recién subidos solo traen link/create aquí dentro
    versions?: { link?: string; create?: string | number }[];
}

interface SeeResponse {
    the_real_name?: string;
    name_esp?: string;
    _name?: string;
    _imagen?: string;
    _sinopsis?: string;
    _status?: string;
    // Obras antiguas: `_extras.autores`. Obras nuevas: `autor` / `artista` (sin `_extras`)
    _extras?: { autores?: string[] };
    autor?: ApiCreator[];
    artista?: ApiCreator[];
    _categoris?: Array<Record<string, string>>;
    _demografi?: string;
    _tipo?: string;
    _erotico?: string;
    _creation?: string;
    chapters?: ApiChapter[];
}

// Item genérico de listados (biblioteca / home). Los campos varían por endpoint.
interface ListItem {
    real_id?: string;
    _id?: string;
    id_manhwa?: string;
    id_rel?: string;
    link?: string;
    the_real_name?: string;
    name_esp?: string;
    _name?: string;
    name?: string;
    name_manhwa?: string;
    _imagen?: string;
    imagen?: string;
    img?: string;
    // Fecha del último capítulo (solo en las listas de "nuevos capítulos")
    create?: string | number;
}

interface NuevosResponse {
    utimos_mangas_creados?: ListItem[];
    // Nov 2026: las obras nuevas +18 vienen aparte
    utimos_mangas_creados_18?: ListItem[];
    top?: { manhwas_esp?: ListItem[] };
    manhwas?: { manhwas_esp?: ListItem[] };
}

interface LatestResponse {
    manhwas?: { manhwas_esp?: ListItem[] };
}

export class ManhwaWeb extends Source {

    requestManager = createRequestManager({
        requestsPerSecond: 3,
        requestTimeout: 20000,
        interceptor: {
            interceptRequest: async (request: Request): Promise<Request> => {
                request.headers = {
                    ...(request.headers ?? {}),
                    "Origin": WEB_URL,
                    "Referer": `${WEB_URL}/`,
                    "User-Agent": USER_AGENT,
                    "Accept": "application/json, text/plain, */*",
                    "Cache-Control": "no-cache",
                    "Pragma": "no-cache",
                    "Expires": "0",
                    "If-None-Match": "" // Bust ETag cache
                };
                return request;
            },
            interceptResponse: async (response: Response): Promise<Response> => {
                return response;
            },
        },
    });

    // Caché del endpoint /manhwa/see/{id}, compartido por getMangaDetails y getChapters
    private seeCache = new Map<string, { data: SeeResponse; expiry: number }>();

    // --- Helpers ---

    // Petición GET + validación de status + parseo JSON (centraliza el manejo de errores)
    private async fetchJson<T = any>(url: string): Promise<T> {
        const request = createRequestObject({ url, method: "GET" });
        const response = await this.requestManager.schedule(request, 1);

        if (response.status < 200 || response.status >= 300) {
            throw new Error(`La petición falló (${response.status}): ${url}`);
        }
        try {
            return JSON.parse(response.data) as T;
        } catch (e) {
            throw new Error(`Error al parsear JSON de ${url}: ${e}`);
        }
    }

    // Obtiene el detalle de una obra con caché (evita dos llamadas al abrir un manga)
    private async getSee(mangaId: string): Promise<SeeResponse> {
        const now = Date.now();
        const cached = this.seeCache.get(mangaId);
        if (cached && cached.expiry > now) return cached.data;

        const data = await this.fetchJson<SeeResponse>(`${API_URL}/manhwa/see/${mangaId}`);

        if (this.seeCache.size >= SEE_CACHE_MAX) this.seeCache.clear();
        this.seeCache.set(mangaId, { data, expiry: now + SEE_CACHE_TTL });
        return data;
    }

    private getIdFromItem(item: ListItem): string {
        return item.real_id || item._id || item.id_manhwa || (item.link ? item.link.split('/').filter(Boolean).pop() ?? "" : "") || "";
    }

    private pickTitle(item: ListItem): string {
        return item.the_real_name || item.name_esp || item._name || item.name || item.name_manhwa || "Sin título";
    }

    private pickImage(item: ListItem): string {
        return item._imagen || item.imagen || item.img || FALLBACK_COVER;
    }

    private buildTile(id: string, item: ListItem): MangaTile {
        return createMangaTile({
            id,
            title: createIconText({ text: this.pickTitle(item) }),
            image: this.pickImage(item)
        });
    }

    private joinCreators(list?: ApiCreator[]): string {
        if (!Array.isArray(list)) return "";
        return list
            .map((c) => (c?.name ?? "").trim())
            .filter((n) => n.length > 0)
            .join(", ");
    }

    // Últimos capítulos subidos. El backend nuevo los expone en /latest/new-manhwa
    // (ids en `id_rel`); si ese endpoint fallara se recurre al bloque `manhwas`
    // de /manhwa/nuevos (ids en `id_manhwa`).
    private async getLatestUpdates(fallback?: NuevosResponse): Promise<ListItem[]> {
        let list: ListItem[] = [];
        try {
            const data = await this.fetchJson<LatestResponse>(`${API_URL}/latest/new-manhwa`);
            list = data.manhwas?.manhwas_esp ?? [];
        } catch {
            list = fallback?.manhwas?.manhwas_esp ?? [];
        }

        const seen = new Set<string>();
        return list
            .map((item) => ({ ...item, create: item.create ? new Date(item.create).getTime() || 0 : 0 }))
            .sort((a, b) => b.create - a.create)
            .filter((item) => {
                const id = item.id_rel || item.id_manhwa || '';
                if (!id || seen.has(id)) return false;
                seen.add(id);
                return true;
            });
    }

    // Mapea el estado textual de la API al enum numérico de Paperback
    private mapStatus(statusText?: string): number {
        const s = (statusText || "").toLowerCase();
        if (s.includes("finalizado")) return 1; // COMPLETED
        if (s.includes("pausado")) return 2;     // HIATUS
        return 0;                                // ONGOING
    }

    // 1. Detalles del manga
    async getMangaDetails(mangaId: string): Promise<Manga> {
        const data = await this.getSee(mangaId);

        const title = this.pickTitle(data);
        const image = data._imagen || FALLBACK_COVER;
        const desc = data._sinopsis || "Sin descripción disponible.";
        const author = this.joinCreators(data.autor) || data._extras?.autores?.join(', ') || "Desconocido";
        const artist = this.joinCreators(data.artista) || undefined;

        const tags: Tag[] = [];
        if (Array.isArray(data._categoris)) {
            for (const cat of data._categoris) {
                const key = Object.keys(cat)[0];
                if (key) tags.push(createTag({ id: key, label: cat[key] ?? key, type: 'blue' }));
            }
        }
        if (data._demografi) tags.push(createTag({ id: data._demografi, label: data._demografi.toUpperCase(), type: 'green' }));
        if (data._tipo) tags.push(createTag({ id: data._tipo, label: data._tipo.toUpperCase(), type: 'yellow' }));

        return createManga({
            id: mangaId,
            titles: [title],
            image: image,
            rating: 0,
            status: this.mapStatus(data._status),
            author: author,
            artist: artist,
            desc: desc,
            hentai: data._erotico === "si",
            lastUpdate: data._creation ? new Date(data._creation) : new Date(),
            tags: [createTagSection({ id: '0', label: 'Géneros', tags })]
        });
    }

    // 2. Capítulos
    async getChapters(mangaId: string): Promise<Chapter[]> {
        const data = await this.getSee(mangaId);
        const rawChapters = data.chapters ?? [];
        const chapters: Chapter[] = [];

        for (const ch of rawChapters) {
            let chId = "";
            const espLink = ch.link ?? ch.versions?.find((v) => v.link)?.link;
            const link = espLink ?? ch.link_raw;
            if (link) {
                chId = link.split('/').filter(Boolean).pop() ?? "";
            }
            if (!chId) chId = `${mangaId}-${ch.chapter}_01`;
            const created = ch.create ?? ch.versions?.[0]?.create;
            const isRaw = !espLink && !!ch.link_raw;

            chapters.push(createChapter({
                id: chId,
                mangaId: mangaId,
                name: isRaw ? `Capítulo ${ch.chapter} (Raw)` : `Capítulo ${ch.chapter}`,
                chapNum: parseFloat(String(ch.chapter)) || 0, // Soporta decimales (ej. 51.2)
                time: created ? new Date(created) : new Date(),
                langCode: isRaw ? "ko" : "es",
            }));
        }

        // Más reciente primero
        return chapters.reverse();
    }

    // Los enlaces de capítulo de la API llevan el `_id` interno de la obra, y el sitio
    // abre el lector con `link.replace(_id, real_id)`. En las obras donde ambos difieren
    // (clases_1671363177 → secret_class_1679631363177-325_01) el lector solo responde al
    // real_id, que es el mangaId. El chapterId guardado no se toca (el progreso de lectura
    // va atado a él): se traduce aquí, y el original queda de respaldo.
    private readerIds(mangaId: string, chapterId: string): string[] {
        // `{slug}-{capítulo}_{versión}`: el slug puede traer `-`, el resto no
        const dash = chapterId.lastIndexOf('-');
        if (dash <= 0 || chapterId.startsWith(`${mangaId}-`)) return [chapterId];
        return [`${mangaId}${chapterId.slice(dash)}`, chapterId];
    }

    // 3. Páginas del capítulo
    async getChapterDetails(mangaId: string, chapterId: string): Promise<ChapterDetails> {
        // El lector usa /chapters/see_new (img en la raíz); el antiguo /chapters/see
        // (img dentro de chapter) da 404 en los capítulos nuevos y queda de respaldo.
        type ReaderResponse = { img?: string[]; chapter?: { img?: string[] } | number };
        let data: ReaderResponse | undefined;
        for (const id of this.readerIds(mangaId, chapterId)) {
            try {
                data = await this.fetchJson<ReaderResponse>(`${API_URL}/chapters/see_new/${id}`);
                break;
            } catch {
                // siguiente candidato
            }
        }
        data ??= await this.fetchJson<ReaderResponse>(`${API_URL}/chapters/see/${chapterId}`);
        const legacy = typeof data.chapter === "object" ? data.chapter?.img : undefined;
        const raw = Array.isArray(data.img) ? data.img : Array.isArray(legacy) ? legacy : [];
        // Solo URLs https: descarta cualquier esquema raro que traiga la API
        const pages = raw.filter((p) => typeof p === "string" && p.startsWith("https://"));

        return createChapterDetails({
            id: chapterId,
            mangaId: mangaId,
            pages: pages,
        });
    }

    // 4. Búsqueda
    async getSearchResults(query: SearchRequest, metadata: any): Promise<PagedResults> {
        const page = metadata?.page ?? 0;
        const term = encodeURIComponent(query.title ?? "");
        const url = `${API_URL}/manhwa/library?buscar=${term}&estado=&tipo=&erotico=&demografia=&order_item=alfabetico&order_dir=desc&page=${page}&generes=`;

        const data = await this.fetchJson<{ data?: ListItem[]; next?: boolean }>(url);
        const results = data.data ?? [];

        const tiles = results.map((item) => this.buildTile(this.getIdFromItem(item), item));

        return createPagedResults({
            results: tiles,
            metadata: data.next ? { page: page + 1 } : undefined
        });
    }

    // 5. Secciones de la página principal (/manhwa/nuevos)
    async getHomePageSections(sectionCallback: (section: HomeSection) => void): Promise<void> {
        const data = await this.fetchJson<NuevosResponse>(`${API_URL}/manhwa/nuevos`);

        // Nuevas Obras
        const newSection = createHomeSection({
            id: 'new_works',
            title: 'Nuevas Obras',
            type: HomeSectionType.singleRowNormal,
            view_more: false
        });
        sectionCallback(newSection);
        newSection.items = (data.utimos_mangas_creados ?? []).map((item) => this.buildTile(this.getIdFromItem(item), item));
        sectionCallback(newSection);

        // Nuevas Obras +18 (el sitio las separa ahora en utimos_mangas_creados_18)
        const new18Section = createHomeSection({
            id: 'new_works_18',
            title: 'Nuevas Obras +18',
            type: HomeSectionType.singleRowNormal,
            view_more: false
        });
        sectionCallback(new18Section);
        new18Section.items = (data.utimos_mangas_creados_18 ?? []).map((item) => this.buildTile(this.getIdFromItem(item), item));
        sectionCallback(new18Section);

        // Lo más leído
        const popularSection = createHomeSection({
            id: 'popular',
            title: 'Lo más leído',
            type: HomeSectionType.singleRowLarge,
            view_more: false
        });
        sectionCallback(popularSection);
        popularSection.items = (data.top?.manhwas_esp ?? []).map((item) => this.buildTile(this.getIdFromItem(item), item));
        sectionCallback(popularSection);

        // Nuevos Capítulos (deduplicado por manga)
        const latestSection = createHomeSection({
            id: 'latest_updates',
            title: 'Nuevos Capítulos',
            type: HomeSectionType.singleRowNormal,
            view_more: false
        });
        sectionCallback(latestSection);
        latestSection.items = (await this.getLatestUpdates(data))
            .map((item) => this.buildTile(item.id_rel || item.id_manhwa || '', item));
        sectionCallback(latestSection);
    }
}
