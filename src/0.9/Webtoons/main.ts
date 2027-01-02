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
    SelectRow,
    SettingsFormProviding,
    SourceManga,
    Tag,
    TagSection,
    ToggleRow,
} from "@paperback/types";

import * as cheerio from "cheerio";

import { fallbackCover, HostPolicy, HttpStatusError, isOk } from "../shared/net";

// Webtoons oficial. La web de escritorio (www) sirve páginas SSR estables y la
// móvil (m.) expone JSON de búsqueda y episodios. El idioma del catálogo es
// configurable (ES/EN) — cada idioma tiene sus propios titleNo.
const WWW_URL = "https://www.webtoons.com";
const MOBILE_URL = "https://m.webtoons.com";
const THUMB_HOST = "https://webtoon-phinf.pstatic.net";
const FALLBACK_COVER = fallbackCover("Webtoons");
const SEARCH_PAGE_SIZE = 20;
// Hosts propios: el sitio (www/m) y pstatic.net, el CDN de Naver que sirve sus imágenes.
// Sólo ellos reciben el referer del sitio.
const HOSTS = new HostPolicy(["webtoons.com", "pstatic.net"]);

const DESKTOP_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const MOBILE_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 Mobile/15E148 Safari/604.1";

interface WebtoonsMetadata {
    start?: number;
}

// --- Ajuste de idioma ---
const LANG_STATE_KEY = "webtoons.language";
const LANGS = [
    { id: "es", title: "Español" },
    { id: "en", title: "English" },
];

function getLanguage(): string {
    const v = Application.getState(LANG_STATE_KEY);
    return v === "en" ? "en" : "es";
}

// --- Ajuste NSFW (+18) ---
// Por defecto respeta el filtro de contenido adulto del perfil de la app;
// el usuario puede sobreescribirlo desde los ajustes de la extensión.
const NSFW_STATE_KEY = "webtoons.showNsfw";

function getShowNsfw(): boolean {
    const v = Application.getState(NSFW_STATE_KEY);
    if (typeof v === "boolean") return v;
    try {
        return typeof Application.filterAdultTitles === "boolean" ? !Application.filterAdultTitles : true;
    } catch {
        return true;
    }
}

class WebtoonsSettingsForm extends Form {
    private lang = getLanguage();
    private showNsfw = getShowNsfw();

    async updateShowNsfw(value: boolean): Promise<void> {
        this.showNsfw = value;
        Application.setState(value, NSFW_STATE_KEY);
        this.reloadForm();
    }

    async updateLanguage(value: string[]): Promise<void> {
        this.lang = value[0] === "en" ? "en" : "es";
        Application.setState(this.lang, LANG_STATE_KEY);
        this.reloadForm();
    }

    override getSections() {
        return [
            Section(
                {
                    id: "idioma",
                    footer: "Idioma del catálogo (búsqueda y descubrimiento). Cada idioma tiene su propio catálogo de series.",
                },
                [
                    SelectRow("language", {
                        title: "Idioma / Language",
                        value: [this.lang],
                        minItemCount: 1,
                        maxItemCount: 1,
                        layout: "list",
                        items: LANGS,
                        onValueChange: Application.Selector<
                            WebtoonsSettingsForm,
                            (value: string[]) => Promise<void>
                        >(this, "updateLanguage"),
                    }),
                ],
            ),
            Section(
                {
                    id: "contenido",
                    footer: "Oculta de la búsqueda y de las secciones las series que Webtoons marca como no aptas para menores.",
                },
                [
                    ToggleRow("show_nsfw", {
                        title: "Mostrar contenido +18 (NSFW)",
                        value: this.showNsfw,
                        onValueChange: Application.Selector<
                            WebtoonsSettingsForm,
                            (value: boolean) => Promise<void>
                        >(this, "updateShowNsfw"),
                    }),
                ],
            ),
        ];
    }
}

class WebtoonsInterceptor extends PaperbackInterceptor {
    override async interceptRequest(request: Request): Promise<Request> {
        const isMobileApi = request.url.startsWith(MOBILE_URL);
        request.headers = {
            ...request.headers,
            // Las imágenes de pstatic.net exigen referer de webtoons.com;
            // a hosts ajenos no se envía: delataría qué sitio se lee.
            ...(HOSTS.isOwn(request.url) ? { referer: `${WWW_URL}/` } : {}),
            "user-agent": isMobileApi ? MOBILE_UA : DESKTOP_UA,
            accept: isMobileApi ? "application/json, text/plain, */*" : "text/html,application/xhtml+xml,*/*;q=0.8",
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

type WebtoonsImplementation = Extension &
    SearchResultsProviding &
    MangaProviding &
    ChapterProviding &
    DiscoverSectionProviding &
    SettingsFormProviding;

export class WebtoonsExtension implements WebtoonsImplementation {
    requestManager = new WebtoonsInterceptor("main");
    globalRateLimiter = new BasicRateLimiter("rateLimiter", {
        numberOfRequests: 4,
        bufferInterval: 1,
        ignoreImages: true,
    });

    async initialise(): Promise<void> {
        this.requestManager.registerInterceptor();
        this.globalRateLimiter.registerInterceptor();
    }

    async getSettingsForm(): Promise<Form> {
        return new WebtoonsSettingsForm();
    }

    // ---- fetch helpers ----

    private async fetchText(url: string): Promise<string> {
        const [response, data] = await Application.scheduleRequest({ url, method: "GET" });
        if (!isOk(response.status)) {
            throw new HttpStatusError(response.status, url, `La petición falló (${response.status}): ${url}`);
        }
        return Application.arrayBufferToUTF8String(data);
    }

    private async fetchJson<T = any>(url: string): Promise<T> {
        return JSON.parse(await this.fetchText(url)) as T;
    }

    private absThumb(path: string): string {
        const p = (path || "").trim();
        if (!p) return FALLBACK_COVER;
        return p.startsWith("http") ? p : `${THUMB_HOST}${p}`;
    }

    // ---- manga details ----
    // mangaId = titleNo. /episodeList?titleNo=N redirige a la página canónica de la serie.

    async getMangaDetails(mangaId: string): Promise<SourceManga> {
        const html = await this.fetchText(`${WWW_URL}/episodeList?titleNo=${mangaId}`);
        const $ = cheerio.load(html);

        // El <h1> parte los títulos largos con <br>: sin el espacio, .text() pega
        // las palabras ("El ave guardiánque surca el mar").
        const subj = $("h1.subj, h3.subj").first();
        subj.find("br").replaceWith(" ");
        const title =
            subj.text().replace(/\s+/g, " ").trim() ||
            $('meta[property="og:title"]').attr("content")?.trim() ||
            mangaId;
        const image = $('meta[property="og:image"]').attr("content") || FALLBACK_COVER;
        const synopsis = $("p.summary").first().text().trim() || "Sin descripción disponible.";
        const author = $(".author_area, .author").first().text().replace(/información del autor/i, "").trim() || undefined;
        const genre = $("h2.genre, .genre").first().text().trim();

        const tags: Tag[] = [];
        if (genre) tags.push({ id: genre.toLowerCase().replace(/\s+/g, "-"), title: genre });
        const tagGroups: TagSection[] = [];
        if (tags.length > 0) tagGroups.push({ id: "genres", title: "Géneros", tags });

        // Los originals en emisión no exponen estado claro; "COMPLETADO" aparece como badge
        const pageText = $(".detail_header, #content").text();
        const status = /completad|completed/i.test(pageText) ? "Completed" : "Ongoing";

        return {
            mangaId,
            mangaInfo: {
                primaryTitle: title,
                secondaryTitles: [],
                thumbnailUrl: image,
                synopsis,
                contentRating: ContentRating.MATURE,
                status,
                author,
                tagGroups,
                shareUrl: `${WWW_URL}/episodeList?titleNo=${mangaId}`,
            },
        };
    }

    // ---- chapters ----

    async getChapters(sourceManga: SourceManga): Promise<Chapter[]> {
        const json = await this.fetchJson<any>(
            `${MOBILE_URL}/api/v1/webtoon/${sourceManga.mangaId}/episodes?pageSize=99999`,
        );
        // Para una serie retirada la API responde 200 con "result": null
        const eps = json?.result?.episodeList;
        if (!Array.isArray(eps)) throw new Error("Webtoons ya no ofrece esta serie o no respondió bien.");

        const chapters: Chapter[] = [];
        const seen = new Set<string>();
        for (const ep of eps) {
            // chapterId = viewerLink (path relativo con title_no y episode_no incluidos)
            const link = (ep?.viewerLink ?? "").trim();
            const epNo = ep?.episodeNo;
            if (!link || epNo == null || seen.has(link)) continue;
            seen.add(link);

            chapters.push({
                chapterId: link,
                sourceManga,
                title: (ep?.episodeTitle ?? "").trim() || undefined,
                chapNum: parseFloat(String(epNo)) || 0,
                publishDate: ep?.exposureDateMillis ? new Date(ep.exposureDateMillis) : undefined,
                // El idioma es el de la serie, no el del ajuste: puede haber guardadas de los dos
                langCode: link.match(/^\/(en|es)\//)?.[1] ?? getLanguage(),
            });
        }

        chapters.sort((a, b) => b.chapNum - a.chapNum);
        return chapters;
    }

    // Los "motion toon" (con sonido y animación) no traen imágenes en la página, sino la dirección de un
    // JSON con sus viñetas. Se leen como una tira normal.
    private async motionPages(html: string): Promise<string[]> {
        const documentUrl = html.match(/documentURL:\s*'([^']+)'/)?.[1];
        const template = html.match(/stillcut:\s*'([^']+)'/)?.[1];
        if (!documentUrl || !template) return [];
        const json = await this.fetchJson<any>(
            documentUrl.startsWith("http") ? documentUrl : `${WWW_URL}${documentUrl}`,
        );
        // Vienen ya en orden de lectura; por nombre, "014-100(10)" quedaría delante de "014-100(2)"
        const cuts: Record<string, string> = json?.assets?.stillcut ?? {};
        return Object.values(cuts)
            .map((file) => template.replace("{=filename}", file))
            .filter((url) => url.startsWith("https://"));
    }

    async getChapterDetails(chapter: Chapter): Promise<ChapterDetails> {
        const html = await this.fetchText(`${WWW_URL}${chapter.chapterId}`);
        const $ = cheerio.load(html);

        const pages: string[] = [];
        $("img._images").each((_i, el) => {
            const src = ($(el).attr("data-url") || $(el).attr("src") || "").trim();
            if (src.startsWith("https://")) pages.push(src);
        });
        if (pages.length === 0) pages.push(...(await this.motionPages(html)));
        // Un capítulo sin páginas se abriría en blanco y sin aviso.
        if (pages.length === 0) throw new Error(`No se encontraron páginas en el capítulo ${chapter.chapterId}`);

        return { id: chapter.chapterId, mangaId: chapter.sourceManga.mangaId, pages };
    }

    // ---- search ----

    async getSearchResults(
        query: SearchQuery<Metadata>,
        metadata: Metadata | undefined,
    ): Promise<PagedResults<SearchResultItem>> {
        const lang = getLanguage();
        const term = encodeURIComponent(query.title ?? "");
        const start = (metadata as WebtoonsMetadata | undefined)?.start ?? 1;
        // Sin searchType solo llega un resumen con 3 series
        const json = await this.fetchJson<any>(
            `${MOBILE_URL}/${lang}/search/result?keyword=${term}&searchType=WEBTOON&start=${start}`,
        );
        const result = json?.result?.webtoonResult;
        const found: any[] = result?.titleList ?? [];

        const showNsfw = getShowNsfw();
        const items: SearchResultItem[] = [];
        const seen = new Set<string>();
        for (const t of found) {
            const id = String(t?.titleNo ?? "");
            if (!id || seen.has(id)) continue;
            if (!showNsfw && t?.unsuitableForChildren) continue;
            seen.add(id);
            items.push({
                mangaId: id,
                title: (t?.title ?? "").trim(),
                subtitle: (t?.writingAuthorName ?? "").trim() || undefined,
                imageUrl: this.absThumb(t?.thumbnailMobile),
                // Sin contentRating explícito la app trata el ítem como "Unknown"
                // y difumina la portada con una "U"; se declara siempre.
                contentRating: t?.unsuitableForChildren ? ContentRating.ADULT : ContentRating.MATURE,
            });
        }

        const next = start + SEARCH_PAGE_SIZE;
        const hasNext = found.length > 0 && next <= (result?.totalCount ?? 0);
        return { items, metadata: hasNext ? { start: next } : undefined };
    }

    // ---- discover ----

    async getDiscoverSections(): Promise<DiscoverSection[]> {
        return [
            { id: "trending", title: "Trending", type: DiscoverSectionType.featured },
            { id: "originals", title: "Originals", type: DiscoverSectionType.simpleCarousel },
        ];
    }

    async getDiscoverSectionItems(
        section: DiscoverSection,
        _metadata: Metadata | undefined,
    ): Promise<PagedResults<DiscoverSectionItem>> {
        const lang = getLanguage();
        const url = section.id === "trending" ? `${WWW_URL}/${lang}/ranking/trending` : `${WWW_URL}/${lang}/originals`;
        const html = await this.fetchText(url);
        const $ = cheerio.load(html);

        const showNsfw = getShowNsfw();
        const items: DiscoverSectionItem[] = [];
        const seen = new Set<string>();

        $('a[href*="title_no="]').each((_i, el) => {
            const a = $(el);
            const href = a.attr("href") || "";
            const idMatch = href.match(/title_no=(\d+)/);
            if (!idMatch) return;
            const mangaId = idMatch[1];
            if (!mangaId || seen.has(mangaId)) return;

            const img = a.find("img").first();
            const image = (img.attr("src") || img.attr("data-src") || "").trim();
            // El alt de la portada es el título; los rankings meten el nº de puesto en strong
            const title =
                img.attr("alt")?.trim() ||
                a.find(".subj, .title").first().text().trim() ||
                "";
            if (!title || !image) return;

            seen.add(mangaId);
            const adult = a.closest("[data-title-unsuitable-for-children]").attr("data-title-unsuitable-for-children") === "true" ||
                a.find('[data-title-unsuitable-for-children="true"]').length > 0;
            if (adult && !showNsfw) return;

            const rating = adult ? ContentRating.ADULT : ContentRating.MATURE;
            if (section.type === DiscoverSectionType.featured) {
                items.push({
                    type: "featuredCarouselItem",
                    mangaId,
                    imageUrl: this.absThumb(image),
                    title,
                    contentRating: rating,
                });
            } else {
                items.push({
                    type: "simpleCarouselItem",
                    mangaId,
                    imageUrl: this.absThumb(image),
                    title,
                    contentRating: rating,
                });
            }
        });

        return { items, metadata: undefined };
    }
}

export const Webtoons = new WebtoonsExtension();
