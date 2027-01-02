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
import { encodeUrl, fallbackCover, headerOf, HostPolicy, HttpStatusError, isOk } from "../shared/net";
import { emptyPageImage } from "./emptyPage";

// URLs base
// El backend dejó de servirse desde Railway (manhwawebbackend-production.up.railway.app)
// y ahora vive en api.manhwaweb.com. Mismos endpoints y mismo formato de respuesta.
const API_URL = "https://api.manhwaweb.com";
const WEB_URL = "https://manhwaweb.com";
const FALLBACK_COVER = fallbackCover("ManhwaWeb");
// Únicos hosts que reciben Referer/Origin: el sitio, su API y el CDN de imágenes.
// El CDN (img1mw.xyz, img2mw.xyz) exige el Referer y vive en dominios desechables que
// pueden cambiar, así que además se aprende el host de cada imagen que devuelve la API.
const HOSTS = new HostPolicy(["manhwaweb.com", "img1mw.xyz", "img2mw.xyz"], "manhwaweb.imageHosts");

// Obras de "Lo más leído" ya localizadas (ver resolvePopular): { id del enlace: [real_id, 1 si es +18] }
const POPULAR_STATE_KEY = "manhwaweb.popularIds";

const SEE_CACHE_TTL = 60_000;
const SEE_CACHE_MAX = 50;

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
    // Obras retiradas por derechos de autor: llegan sin capítulos
    copyright?: unknown;
    chapters?: ApiChapter[];
}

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
    _erotico?: string;
    // Fecha del último capítulo (solo en las listas de "nuevos capítulos")
    create?: string | number;
}

interface LibraryResponse {
    data?: ListItem[];
    next?: boolean;
}

interface ReaderResponse {
    img?: string[];
}

interface ManhwaWebMetadata {
    page?: number;
    // Texto que dio resultados, si no fue el que escribió el lector
    text?: string;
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

// --- Ajuste NSFW (+18) ---
// Por defecto respeta el filtro de contenido adulto del perfil de la app;
// el usuario puede sobreescribirlo desde los ajustes de la extensión.
const NSFW_STATE_KEY = "manhwaweb.showNsfw";

function getShowNsfw(): boolean {
    const v = Application.getState(NSFW_STATE_KEY);
    if (typeof v === "boolean") return v;
    try {
        return typeof Application.filterAdultTitles === "boolean" ? !Application.filterAdultTitles : true;
    } catch {
        return true;
    }
}

class ManhwaWebSettingsForm extends Form {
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
                    footer:
                        "Aplica a la búsqueda, a Nuevas Obras y a Lo más leído (y muestra Nuevas Obras +18). La sección " +
                        "Nuevos Capítulos no incluye el dato +18 en la API y no se filtra.",
                },
                [
                    ToggleRow("show_nsfw", {
                        title: "Mostrar contenido +18 (NSFW)",
                        value: this.showNsfw,
                        onValueChange: Application.Selector<
                            ManhwaWebSettingsForm,
                            (value: boolean) => Promise<void>
                        >(this, "updateShowNsfw"),
                    }),
                ],
            ),
        ];
    }
}

class ManhwaWebInterceptor extends PaperbackInterceptor {
    override async interceptRequest(request: Request): Promise<Request> {
        request.headers = {
            ...request.headers,
            ...(HOSTS.isOwn(request.url) ? { origin: WEB_URL, referer: `${WEB_URL}/` } : {}),
            "user-agent": await Application.getDefaultUserAgent(),
            accept: "application/json, text/plain, */*",
            "cache-control": "no-cache",
        };
        return request;
    }

    override async interceptResponse(
        _request: Request,
        response: Response,
        data: ArrayBuffer,
    ): Promise<ArrayBuffer> {
        // Algunas páginas están subidas vacías al CDN (El Asesino Pietro 111, páginas 13 y 77):
        // se cambian por un aviso para que el lector no falle al decodificarlas.
        if (data.byteLength === 0 && isOk(response.status) && headerOf(response, "content-type").startsWith("image/")) {
            return emptyPageImage();
        }
        return data;
    }
}

type ManhwaWebImplementation = Extension &
    SearchResultsProviding &
    MangaProviding &
    ChapterProviding &
    DiscoverSectionProviding &
    SettingsFormProviding;

export class ManhwaWebExtension implements ManhwaWebImplementation {
    requestManager = new ManhwaWebInterceptor("main");
    globalRateLimiter = new BasicRateLimiter("rateLimiter", {
        numberOfRequests: 3,
        bufferInterval: 1,
        ignoreImages: true,
    });

    private seeCache = new Map<string, { data: SeeResponse; expiry: number }>();

    async initialise(): Promise<void> {
        this.requestManager.registerInterceptor();
        this.globalRateLimiter.registerInterceptor();
    }

    async getSettingsForm(): Promise<Form> {
        return new ManhwaWebSettingsForm();
    }

    // ---- fetch helpers ----

    // El lector ve este texto tal cual en la app: que diga la causa, no solo el número.
    private statusMessage(status: number, url: string): string {
        if (status === 404) return `ManhwaWeb ya no tiene este contenido (404): ${url}`;
        if (status === 429) {
            return `ManhwaWeb está limitando las peticiones (429). Espera un momento y vuelve a intentarlo: ${url}`;
        }
        if (status >= 500) return `ManhwaWeb no está respondiendo (error ${status}). Inténtalo más tarde: ${url}`;
        return `La petición falló (${status}): ${url}`;
    }

    private async fetchJson<T = any>(url: string): Promise<T> {
        const [response, data] = await Application.scheduleRequest({ url, method: "GET" });
        if (!isOk(response.status)) {
            throw new HttpStatusError(response.status, url, this.statusMessage(response.status, url));
        }
        try {
            return JSON.parse(Application.arrayBufferToUTF8String(data)) as T;
        } catch {
            throw new Error(`ManhwaWeb devolvió una respuesta que no se puede leer. Inténtalo más tarde: ${url}`);
        }
    }

    private async getSee(mangaId: string): Promise<SeeResponse> {
        const now = Date.now();
        const cached = this.seeCache.get(mangaId);
        if (cached && cached.expiry > now) return cached.data;

        const data = await this.fetchJson<SeeResponse>(`${API_URL}/manhwa/see/${mangaId}`);
        // Un 200 con otro formato (aviso de error, objeto vacío) no es una ficha: darlo por
        // bueno dejaría la obra "Sin título" y sin capítulos en la biblioteca del lector.
        if (!data || typeof data !== "object" || !Array.isArray(data.chapters)) {
            throw new Error("ManhwaWeb devolvió una ficha con un formato inesperado. Inténtalo más tarde.");
        }
        if (this.seeCache.size >= SEE_CACHE_MAX) this.seeCache.clear();
        this.seeCache.set(mangaId, { data, expiry: now + SEE_CACHE_TTL });
        return data;
    }

    // ---- utils ----

    // Los IDs en 0.9 solo admiten alfanuméricos y `._-@()[]%?#+=/&:`. Algunos slugs
    // traen `¡`/`!` (¡me_canse_..._multimillonario!_...) → se percent-encodean. El
    // backend acepta el slug encodeado en la URL, así que no hace falta decodificar.
    private toSafeId(id: string): string {
        return id.replace(/[^A-Za-z0-9._\-@()[\]%?#+=/&:]/g, (c) => {
            const enc = encodeURIComponent(c);
            if (enc !== c) return enc;
            return "%" + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0");
        });
    }

    private getIdFromItem(item: ListItem): string {
        return this.toSafeId(
            item.real_id ||
                item._id ||
                item.id_manhwa ||
                (item.link ? item.link.split("/").filter(Boolean).pop() ?? "" : "") ||
                "",
        );
    }

    private pickTitle(item: ListItem): string {
        return item.the_real_name || item.name_esp || item._name || item.name || item.name_manhwa || "Sin título";
    }

    private pickImage(item: ListItem): string {
        const image = encodeUrl(item._imagen || item.imagen || item.img || FALLBACK_COVER);
        HOSTS.learn(image);
        return image;
    }

    // Sin contentRating explícito la app trata el ítem como "Unknown" y difumina
    // la portada con una "U"; se declara siempre (ADULT si la API lo marca +18).
    private ratingFromItem(item: ListItem): ContentRating {
        return item._erotico === "si" ? ContentRating.ADULT : ContentRating.MATURE;
    }

    private searchItemFromItem(item: ListItem): SearchResultItem {
        return {
            mangaId: this.getIdFromItem(item),
            title: this.pickTitle(item),
            imageUrl: this.pickImage(item),
            contentRating: this.ratingFromItem(item),
        };
    }

    private discoverItemFromItem(item: ListItem, id: string, featured: boolean): DiscoverSectionItem {
        const base = {
            mangaId: id,
            imageUrl: this.pickImage(item),
            title: this.pickTitle(item),
            contentRating: this.ratingFromItem(item),
        };
        return featured
            ? { type: "featuredCarouselItem", ...base }
            : { type: "simpleCarouselItem", ...base };
    }

    private joinCreators(list?: ApiCreator[]): string {
        if (!Array.isArray(list)) return "";
        return list
            .map((c) => (c?.name ?? "").trim())
            .filter((n) => n.length > 0)
            .join(", ");
    }

    private mapStatus(statusText?: string): string {
        const s = (statusText || "").toLowerCase();
        if (s.includes("finalizado")) return "Completed";
        if (s.includes("pausado")) return "Hiatus";
        return "Ongoing";
    }

    // ---- manga details ----

    async getMangaDetails(mangaId: string): Promise<SourceManga> {
        const data = await this.getSee(mangaId);

        const title = this.pickTitle(data);
        const image = this.pickImage(data);
        const removed = data.copyright ? "ManhwaWeb retiró los capítulos de esta obra por derechos de autor.\n\n" : "";
        const synopsis = removed + (data._sinopsis || "Sin descripción disponible.");
        const author = this.joinCreators(data.autor) || data._extras?.autores?.join(", ") || undefined;
        const artist = this.joinCreators(data.artista) || undefined;

        const tags: Tag[] = [];
        if (Array.isArray(data._categoris)) {
            for (const cat of data._categoris) {
                if (!cat || typeof cat !== "object") continue;
                const key = Object.keys(cat)[0];
                if (key) tags.push({ id: key, title: cat[key] ?? key });
            }
        }
        if (data._demografi) tags.push({ id: data._demografi, title: data._demografi.toUpperCase() });
        if (data._tipo) tags.push({ id: data._tipo, title: data._tipo.toUpperCase() });

        const tagGroups: TagSection[] = [];
        if (tags.length > 0) tagGroups.push({ id: "genres", title: "Géneros", tags });

        return {
            mangaId,
            mangaInfo: {
                primaryTitle: title,
                secondaryTitles: [],
                thumbnailUrl: image,
                synopsis,
                contentRating: data._erotico === "si" ? ContentRating.ADULT : ContentRating.MATURE,
                status: this.mapStatus(data._status),
                author,
                artist,
                tagGroups,
                shareUrl: `${WEB_URL}/manhwa/${mangaId}`,
            },
        };
    }

    // ---- chapters ----

    async getChapters(sourceManga: SourceManga): Promise<Chapter[]> {
        const data = await this.getSee(sourceManga.mangaId);
        const rawChapters = data.chapters ?? [];
        const chapters: Chapter[] = [];
        const seen = new Set<string>();

        for (const ch of rawChapters) {
            // Como el sitio: una entrada sin número de capítulo no se muestra
            if (!ch || ch.chapter == null) continue;
            let chId = "";
            // El slug del capítulo incluye el del manga → puede traer `¡`/`!` también
            const espLink = ch.link ?? ch.versions?.find((v) => v?.link)?.link;
            const link = espLink ?? ch.link_raw;
            if (link) chId = this.toSafeId(link.split("/").filter(Boolean).pop() ?? "");
            if (!chId) chId = `${sourceManga.mangaId}-${ch.chapter}_01`;
            // La API repite a veces la misma entrada: dos capítulos con el mismo id son uno solo
            if (seen.has(chId)) continue;
            seen.add(chId);
            const created = ch.create ?? ch.versions?.[0]?.create;
            const isRaw = !espLink && !!ch.link_raw;

            chapters.push({
                chapterId: chId,
                sourceManga,
                title: isRaw ? `Capítulo ${ch.chapter} (Raw)` : `Capítulo ${ch.chapter}`,
                chapNum: parseFloat(String(ch.chapter)) || 0,
                publishDate: created ? new Date(created) : undefined,
                langCode: isRaw ? "ko" : "es",
            });
        }

        return chapters.reverse();
    }

    // Los enlaces de capítulo de la API llevan el `_id` interno de la obra, y el sitio
    // abre el lector con `link.replace(_id, real_id)`. En las obras donde ambos difieren
    // (clases_1671363177 → secret_class_1679631363177-325_01) el lector solo responde al
    // real_id, que es el mangaId. El chapterId guardado no se toca (el progreso de lectura
    // va atado a él): se traduce aquí, y el original queda de respaldo.
    private readerIds(chapter: Chapter): string[] {
        const id = chapter.chapterId;
        const mangaId = chapter.sourceManga.mangaId;
        // `{slug}-{capítulo}_{versión}`: el slug puede traer `-`, el resto no
        const dash = id.lastIndexOf("-");
        if (dash <= 0 || id.startsWith(`${mangaId}-`)) return [id];
        return [`${mangaId}${id.slice(dash)}`, id];
    }

    // Cuando el sitio resube un capítulo (26_01 → 26_02) borra la versión vieja, pero su
    // `link` principal la sigue apuntando: la vigente solo aparece en `versions`.
    private async currentVersionIds(chapter: Chapter): Promise<string[]> {
        const id = chapter.chapterId;
        const idOf = (link: string) => this.toSafeId(link.split("/").filter(Boolean).pop() ?? "");
        const versionsOf = (ch: ApiChapter) =>
            (ch?.versions ?? []).flatMap((v) => (v?.link ? [idOf(v.link)] : [])).filter(Boolean);

        const all = (await this.getSee(chapter.sourceManga.mangaId)).chapters ?? [];
        const number = id.slice(id.lastIndexOf("-") + 1).split("_")[0];
        const match =
            all.find((ch) => (ch?.link && idOf(ch.link) === id) || versionsOf(ch).includes(id)) ??
            all.find((ch) => ch && String(ch.chapter) === number);
        if (!match) return [];
        const tried = this.readerIds(chapter);
        return versionsOf(match)
            .flatMap((chapterId) => this.readerIds({ ...chapter, chapterId }))
            .filter((candidate) => !tried.includes(candidate));
    }

    private async fetchReader(ids: string[]): Promise<ReaderResponse | undefined> {
        for (const id of ids) {
            try {
                return await this.fetchJson<ReaderResponse>(`${API_URL}/chapters/see_new/${id}`);
            } catch (error) {
                // Solo un 404 significa que esa versión no existe. Cualquier otro fallo (límite
                // de peticiones, caída del sitio) se muestra tal cual en vez de seguir probando.
                if (!(error instanceof HttpStatusError) || error.status !== 404) throw error;
            }
        }
        return undefined;
    }

    // Solo URLs https: descarta cualquier esquema raro que traiga la API
    private pagesOf(data: ReaderResponse | undefined): string[] {
        const raw = Array.isArray(data?.img) ? data.img : [];
        return raw.filter((p) => typeof p === "string" && p.startsWith("https://")).map(encodeUrl);
    }

    // Sin páginas, o todas en imageshack, que borró las de este sitio
    private isDead(pages: string[]): boolean {
        return pages.every((page) => page.startsWith("https://imagizer.imageshack.com/"));
    }

    // Páginas de otra versión del mismo capítulo que sí se pueda leer. Es un respaldo: si algo
    // falla no lanza, y queda el resultado de la versión original.
    private async livePages(chapter: Chapter): Promise<string[] | undefined> {
        try {
            for (const id of await this.currentVersionIds(chapter)) {
                const pages = this.pagesOf(await this.fetchReader([id]));
                if (!this.isDead(pages)) return pages;
            }
        } catch {
            return undefined;
        }
        return undefined;
    }

    async getChapterDetails(chapter: Chapter): Promise<ChapterDetails> {
        // El lector usa /chapters/see_new (img en la raíz). El antiguo /chapters/see ya no
        // existe en el sitio: usarlo de respaldo convertía cualquier fallo en un 404 engañoso.
        let data = await this.fetchReader(this.readerIds(chapter));
        data ??= await this.fetchReader(await this.currentVersionIds(chapter));
        if (!data) {
            throw new Error(
                "Este capítulo ya no está en ManhwaWeb (lo borraron o lo resubieron). " +
                    "Actualiza la lista de capítulos de la obra.",
            );
        }
        let pages = this.pagesOf(data);
        if (this.isDead(pages)) pages = (await this.livePages(chapter)) ?? pages;
        if (pages.length === 0) {
            throw new Error("No se encontraron páginas en este capítulo (puede que el sitio haya cambiado)");
        }
        for (const page of pages) HOSTS.learn(page);

        return { id: chapter.chapterId, mangaId: chapter.sourceManga.mangaId, pages };
    }

    // ---- search ----

    // erotico: "" = todo, "no" = sin contenido +18
    private async searchLibrary(text: string, erotico: "" | "no", page = 0): Promise<LibraryResponse> {
        const term = encodeURIComponent(text);
        return this.fetchJson<LibraryResponse>(
            `${API_URL}/manhwa/library?buscar=${term}&estado=&tipo=&erotico=${erotico}&demografia=&order_item=alfabetico&order_dir=desc&page=${page}&generes=`,
        );
    }

    private stripAccents(text: string): string {
        return text
            .normalize("NFD")
            .replace(/[\u0300-\u036f]/g, "")
            .normalize("NFC");
    }

    private foldTitle(text: string): string {
        return this.stripAccents(text.toLowerCase()).replace(/\s+/g, " ").trim();
    }

    async getSearchResults(
        query: SearchQuery<Metadata>,
        metadata: Metadata | undefined,
    ): Promise<PagedResults<SearchResultItem>> {
        const { page = 0, text = (query.title ?? "").trim() } = (metadata as ManhwaWebMetadata | undefined) ?? {};
        const erotico = getShowNsfw() ? "" : "no";
        const results = (data: LibraryResponse, used: string): PagedResults<SearchResultItem> => ({
            items: (data.data ?? []).map((item) => this.searchItemFromItem(item)),
            metadata: data.next ? { page: page + 1, text: used } : undefined,
        });

        const data = await this.searchLibrary(text, erotico, page);
        if (data.data?.length || page > 0 || !text) return results(data, text);

        // El buscador del sitio compara letra por letra, y unos títulos llevan tildes y otros no:
        // si no sale nada se prueba sin ellas y, después, con las dos palabras más largas,
        // dejando solo los títulos que contienen lo escrito.
        const plain = this.stripAccents(text);
        if (plain !== text) {
            const retry = await this.searchLibrary(plain, erotico);
            if (retry.data?.length) return results(retry, plain);
        }
        const wanted = this.foldTitle(text);
        const words = [...new Set(plain.split(/[^\p{L}\p{N}]+/u))]
            .filter((word) => word.length > 2 && word !== plain)
            .sort((a, b) => b.length - a.length)
            .slice(0, 2);
        for (const word of words) {
            const found = (await this.searchLibrary(word, erotico)).data?.filter((item) =>
                [item.the_real_name, item.name_esp].some((name) => this.foldTitle(name ?? "").includes(wanted)),
            );
            if (found?.length) return results({ data: found }, text);
        }
        return { items: [], metadata: undefined };
    }

    // ---- discover ----

    async getDiscoverSections(): Promise<DiscoverSection[]> {
        const sections: DiscoverSection[] = [
            { id: "new_works", title: "Nuevas Obras", type: DiscoverSectionType.simpleCarousel },
        ];
        if (getShowNsfw()) {
            sections.push({ id: "new_works_18", title: "Nuevas Obras +18", type: DiscoverSectionType.simpleCarousel });
        }
        sections.push(
            { id: "popular", title: "Lo más leído", type: DiscoverSectionType.featured },
            { id: "latest_updates", title: "Nuevos Capítulos", type: DiscoverSectionType.simpleCarousel },
        );
        return sections;
    }

    // Los ítems de "Lo más leído" solo traen el enlace, que lleva el `_id` interno de la obra, y la
    // ficha responde únicamente al `real_id`. Casi siempre son iguales; en las obras donde no, la
    // portada daba 404 al tocarla. La biblioteca trae los dos (y el dato +18): se busca cada obra
    // por su título una sola vez y se guarda mientras siga en la lista.
    private async resolvePopular(items: ListItem[]): Promise<ListItem[]> {
        let known: Record<string, [string, number]> = {};
        try {
            known = JSON.parse(String(Application.getState(POPULAR_STATE_KEY) ?? "{}")) ?? {};
        } catch {
            // Estado ilegible: se vuelve a buscar todo.
        }

        const current: Record<string, [string, number]> = {};
        const resolved: ListItem[] = [];
        let available = true;
        for (const item of items) {
            const id = this.getIdFromItem(item);
            let found = known[id];
            if (!found && available) {
                try {
                    found = await this.findInLibrary(id, this.pickTitle(item).trim());
                } catch {
                    // Límite de peticiones o sitio caído: el resto sale con su enlace y se
                    // busca la próxima vez.
                    available = false;
                }
            }
            if (found) current[id] = found;
            resolved.push(found ? { ...item, real_id: found[0], _erotico: found[1] ? "si" : "no" } : item);
        }
        Application.setState(JSON.stringify(current), POPULAR_STATE_KEY);
        return resolved;
    }

    private async findInLibrary(id: string, title: string): Promise<[string, number] | undefined> {
        for (const text of new Set([title, this.stripAccents(title)])) {
            const hit = (await this.searchLibrary(text, "")).data?.find((item) =>
                [item._id, item.real_id].some((value) => value && this.toSafeId(value) === id),
            );
            if (hit?.real_id) return [hit.real_id, hit._erotico === "si" ? 1 : 0];
        }
        return undefined;
    }

    async getDiscoverSectionItems(
        section: DiscoverSection,
        _metadata: Metadata | undefined,
    ): Promise<PagedResults<DiscoverSectionItem>> {
        const featured = section.type === DiscoverSectionType.featured;
        let items: DiscoverSectionItem[] = [];

        if (section.id === "latest_updates") {
            items = (await this.getLatestUpdates()).map((item) =>
                this.discoverItemFromItem(item, this.toSafeId(item.id_rel || item.id_manhwa || ""), featured),
            );
            return { items, metadata: undefined };
        }

        const data = await this.fetchJson<NuevosResponse>(`${API_URL}/manhwa/nuevos`);
        const showNsfw = getShowNsfw();
        let list: ListItem[] | undefined;
        if (section.id === "new_works") list = data.utimos_mangas_creados;
        // El sitio separa ahora las obras +18 en utimos_mangas_creados_18.
        else if (section.id === "new_works_18") list = showNsfw ? data.utimos_mangas_creados_18 : [];
        else if (section.id === "popular") list = await this.resolvePopular(data.top?.manhwas_esp ?? []);

        items = (list ?? [])
            .filter((item) => showNsfw || item._erotico !== "si")
            .map((item) => this.discoverItemFromItem(item, this.getIdFromItem(item), featured));
        return { items, metadata: undefined };
    }

    // Últimos capítulos subidos. El backend nuevo los expone en /latest/new-manhwa
    // (ids en `id_rel`); si ese endpoint fallara se recurre al bloque `manhwas`
    // de /manhwa/nuevos (ids en `id_manhwa`).
    private async getLatestUpdates(): Promise<ListItem[]> {
        let list: ListItem[] = [];
        try {
            const data = await this.fetchJson<LatestResponse>(`${API_URL}/latest/new-manhwa`);
            list = data.manhwas?.manhwas_esp ?? [];
        } catch {
            const data = await this.fetchJson<NuevosResponse>(`${API_URL}/manhwa/nuevos`);
            list = data.manhwas?.manhwas_esp ?? [];
        }

        const seen = new Set<string>();
        return list
            .map((item) => ({ ...item, create: Number(item.create) || 0 }))
            .sort((a, b) => b.create - a.create)
            .filter((item) => {
                const id = item.id_rel || item.id_manhwa || "";
                if (!id || seen.has(id)) return false;
                seen.add(id);
                return true;
            });
    }
}

export const ManhwaWeb = new ManhwaWebExtension();
