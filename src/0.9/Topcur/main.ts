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
} from "@paperback/types";
import * as cheerio from "cheerio";
import { fallbackCover, HostPolicy, HttpStatusError, isOk } from "../shared/net";
import { enforceReaderMarkup, escapeXml, hasReadableContent, isReaderImageUrl, toXmlSafe } from "../shared/xml";

const WEB_URL = "https://animerikosuper.blogspot.com";
// Segundo blog del mismo autor: desde 2023 los índices enlazan en él parte de los capítulos.
const SECOND_BLOG = "animeshoy12";
const FALLBACK_COVER = fallbackCover("Topcur");

// Sólo el blog: blogspot.com es una plataforma compartida, y las imágenes
// (blogger.googleusercontent.com, *.bp.blogspot.com) cargan sin Referer.
const HOSTS = new HostPolicy(["animerikosuper.blogspot.com"]);

// El feed de páginas omite ~10 entradas (SSS-Class entre ellas): sólo son
// alcanzables por URL directa. El catálogo real son estas dos páginas índice
// del menú, que además traen portada de cada novela.
const CATALOG_PAGES = [
    { slug: "lista-de-novelas-ligeras", group: "coreanas" },
    { slug: "novelas-japonesas", group: "japonesas" },
];
const CATALOG_SLUGS = CATALOG_PAGES.map((p) => p.slug);

const CATALOG_TTL = 900_000; // 15 min
const PAGE_TTL = 300_000; // 5 min — el índice de SSS-Class pesa ~150 KB
const PAGE_CACHE_MAX = 8;
const DISCOVER_PER_PAGE = 24;

// Bloques que el índice numera aparte (1, 2, 3… otra vez) y cómo se titulan sus capítulos
const SIDE_LABELS: [RegExp, string][] = [
    [/(?:^|[^\p{L}])(?:side[\s-]+story|historia[\s-]+paralela|story)(?!\p{L})/iu, "Historia paralela"],
    [/(?:^|[^\p{L}])special(?!\p{L})/iu, "Especial"],
    [/(?:^|[^\p{L}])extra(?!\p{L})/iu, "Extra"],
    [/(?:^|[^\p{L}])ep[ií]l[oi]go(?!\p{L})/iu, "Epílogo"],
];
// "Título ll Capítulo 1": segunda parte, escrita con dos eles
const PART_TWO = /(?:^|[^\p{L}])ll(?!\p{L})/iu;

// Palabras que se mantienen en minúscula al normalizar títulos EN MAYÚSCULAS
const LOWERCASE_WORDS = new Set([
    "a", "al", "ante", "con", "contra", "de", "del", "e", "el", "en", "entre",
    "hasta", "la", "las", "lo", "los", "mi", "o", "para", "por", "que", "se",
    "si", "sin", "sobre", "su", "sus", "tras", "un", "una", "y",
]);

interface CatalogEntry {
    mangaId: string;
    title: string;
    cover: string;
    group: string;
}

// Enlace a un capítulo en la página índice de una novela
interface IndexLink {
    chapterId: string;
    text: string;
    volume?: number;
}

interface BlogEntry {
    title: string;
    content: string;
    thumbnail?: string;
    published?: string;
}

interface TopcurMetadata {
    page?: number;
}

class TopcurInterceptor extends PaperbackInterceptor {
    override async interceptRequest(request: Request): Promise<Request> {
        request.headers = {
            ...request.headers,
            // El Referer delata qué sitio se lee: sólo viaja al propio blog.
            ...(HOSTS.isOwn(request.url) ? { referer: `${WEB_URL}/` } : {}),
            "user-agent": await Application.getDefaultUserAgent(),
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

type TopcurImplementation = Extension &
    SearchResultsProviding &
    MangaProviding &
    ChapterProviding &
    DiscoverSectionProviding;

export class TopcurExtension implements TopcurImplementation {
    requestManager = new TopcurInterceptor("main");
    globalRateLimiter = new BasicRateLimiter("rateLimiter", {
        numberOfRequests: 3,
        bufferInterval: 1,
        ignoreImages: true,
    });

    private catalogCache: { data: CatalogEntry[]; expiry: number } | undefined;
    private pageCache = new Map<string, { entry: BlogEntry; expiry: number }>();

    // Las cuatro secciones de discover arrancan a la vez y ninguna encuentra
    // caché todavía, así que sin esto cada una descarga el catálogo entero.
    private catalogRequest: Promise<CatalogEntry[]> | undefined;
    private pageRequests = new Map<string, Promise<BlogEntry>>();

    async initialise(): Promise<void> {
        this.requestManager.registerInterceptor();
        this.globalRateLimiter.registerInterceptor();
    }

    // ---- fetch helpers ----

    // Blogger expone cada página/entrada como JSON consultable por ruta, lo que
    // evita parsear la plantilla completa del blog.
    private async fetchEntry(
        kind: "pages" | "posts",
        path: string,
        blog = WEB_URL,
    ): Promise<BlogEntry | undefined> {
        const url = `${blog}/feeds/${kind}/default?alt=json&max-results=1&path=${path}`;
        const [response, data] = await Application.scheduleRequest({ url, method: "GET" });
        if (!isOk(response.status)) {
            throw new HttpStatusError(response.status, url, `La petición falló (${response.status}): ${path}`);
        }

        const json = JSON.parse(Application.arrayBufferToUTF8String(data));
        const entry = json?.feed?.entry?.[0];
        if (!entry) return undefined;

        return {
            title: (entry.title?.$t ?? "").trim(),
            content: entry.content?.$t ?? "",
            thumbnail: entry["media$thumbnail"]?.url,
            published: entry.published?.$t,
        };
    }

    private async getNovelPage(mangaId: string): Promise<BlogEntry> {
        const cached = this.pageCache.get(mangaId);
        if (cached && cached.expiry > Date.now()) return cached.entry;

        // El índice de una novela puede pesar 200 KB; conviene no descargarlo
        // dos veces si detalles y capítulos se piden a la vez.
        const inFlight = this.pageRequests.get(mangaId);
        if (inFlight) return inFlight;

        const request = this.fetchNovelPage(mangaId).finally(() => {
            this.pageRequests.delete(mangaId);
        });
        this.pageRequests.set(mangaId, request);
        return request;
    }

    private async fetchNovelPage(mangaId: string): Promise<BlogEntry> {
        const entry = await this.fetchEntry("pages", `/p/${mangaId}.html`);
        if (!entry) throw new Error(`No se encontró la novela: ${mangaId}`);

        if (this.pageCache.size >= PAGE_CACHE_MAX) {
            const oldest = this.pageCache.keys().next().value;
            if (oldest !== undefined) this.pageCache.delete(oldest);
        }
        this.pageCache.set(mangaId, { entry, expiry: Date.now() + PAGE_TTL });
        return entry;
    }

    // ---- utils ----

    private normalize(text: string): string {
        return (text || "")
            .toLowerCase()
            .normalize("NFD")
            .replace(/[̀-ͯ]/g, "");
    }

    // Blogger sirve las imágenes con el tamaño incrustado en la ruta (/s72-c/,
    // /w320-h480/) o como sufijo (=s220); las miniaturas del feed llegan a 72 px.
    private resizeImage(url: string | undefined, size = 400): string {
        let normalized = (url ?? "").trim();
        if (normalized.startsWith("//")) normalized = "https:" + normalized;
        if (!normalized.startsWith("https://")) return FALLBACK_COVER;
        return normalized
            .replace(/\/s\d+(?:-c)?\//, `/s${size}/`)
            .replace(/\/w\d+-h\d+(?:-[a-z-]+)?\//, `/s${size}/`)
            .replace(/=s\d+(?:-c)?$/, `=s${size}`);
    }

    private capitalizeWord(word: string): string {
        return word
            .split("-")
            .map((part) => {
                if (!part) return part;
                // Los acrónimos (SSS, TV…) se respetan: en mayúsculas y sin vocales.
                const isAcronym =
                    part.length <= 4 &&
                    part === part.toUpperCase() &&
                    /\p{L}/u.test(part) &&
                    !/[AEIOUÁÉÍÓÚÜ]/i.test(part);
                if (isAcronym) return part;

                return part
                    .toLowerCase()
                    .replace(/^(\P{L}*)(\p{L})/u, (_, prefix, letter) => prefix + letter.toUpperCase());
            })
            .join("-");
    }

    private toTitleCase(text: string): string {
        return text
            .split(" ")
            .map((word, index) => {
                const lower = word.toLowerCase();
                if (index > 0 && LOWERCASE_WORDS.has(lower)) return lower;
                return this.capitalizeWord(word);
            })
            .join(" ");
    }

    // Los títulos del blog arrastran "NOVELA ESPAÑOL"/"NOVELA TOPCUR" y el año.
    private stripSuffix(raw: string): string {
        let title = (raw || "").replace(/\s+/g, " ").trim();
        title = title.replace(/\bnovela\s+(?:ligera|espa(?:ñ|n)ol(?:a)?|topcur)\b/gi, " ");
        title = title.replace(/\bnovela\b\s*$/i, " ");
        title = title.replace(/\b20\d{2}\b\s*$/, " ");
        title = title.replace(/\s*[-–—|]\s*$/, " ");
        return title.replace(/\s{2,}/g, " ").trim();
    }

    private cleanTitle(raw: string): string {
        let title = this.stripSuffix(raw);
        if (!title) return raw.trim();
        // Casi todo el catálogo está EN MAYÚSCULAS; se normaliza para la biblioteca.
        if (title === title.toUpperCase()) title = this.toTitleCase(title);
        return title;
    }

    private pageIdFromUrl(href: string): string | undefined {
        const match = (href || "").match(/animerikosuper\.blogspot\.com\/p\/([^/?#]+?)\.html/);
        return match?.[1];
    }

    // Ruta de la entrada sin ".html". Las del segundo blog llevan su nombre delante, porque hay
    // rutas que existen en los dos.
    private postIdFromUrl(href: string): string | undefined {
        const match = (href || "").match(
            /(animerikosuper|animeshoy12)\.blogspot\.com\/(\d{4}\/\d{2}\/[^/?#]+?)\.html/,
        );
        if (!match) return undefined;
        return match[1] === SECOND_BLOG ? `${SECOND_BLOG}/${match[2]}` : match[2];
    }

    // ---- catálogo ----

    private parseCatalogPage(html: string, group: string): CatalogEntry[] {
        const $ = cheerio.load(html);
        const order: string[] = [];
        const titles = new Map<string, string>();
        const covers = new Map<string, string>();

        // El maquetado es [enlace con el título][portada], pero la portada unas
        // veces enlaza a la página y otras a la propia imagen. Se recorre el
        // documento en orden y se asigna a cada novela la primera imagen que la
        // sigue, lo que cubre ambos casos.
        const seen = new Set<string>();
        let current: string | undefined;

        $("a[href], img").each((_, element) => {
            const tag = (element as { tagName?: string }).tagName?.toLowerCase();

            if (tag === "a") {
                const mangaId = this.pageIdFromUrl($(element).attr("href") ?? "");
                // Los enlaces a imágenes u otros destinos no cambian la novela activa.
                if (!mangaId || CATALOG_SLUGS.includes(mangaId)) return;

                current = mangaId;
                if (!seen.has(mangaId)) {
                    seen.add(mangaId);
                    order.push(mangaId);
                }

                const text = $(element).text().replace(/\s+/g, " ").trim();
                if (text && !titles.has(mangaId)) titles.set(mangaId, text);
                return;
            }

            if (!current || covers.has(current)) return;
            const source = $(element).attr("src");
            if (source) covers.set(current, this.resizeImage(source));
        });

        return order.map((mangaId) => ({
            mangaId,
            title: this.cleanTitle(titles.get(mangaId) ?? mangaId.replace(/-/g, " ")),
            cover: covers.get(mangaId) ?? FALLBACK_COVER,
            group,
        }));
    }

    private async getCatalog(): Promise<CatalogEntry[]> {
        if (this.catalogCache && this.catalogCache.expiry > Date.now()) {
            return this.catalogCache.data;
        }

        const inFlight = this.catalogRequest;
        if (inFlight) return inFlight;

        const request = this.fetchCatalog().finally(() => {
            this.catalogRequest = undefined;
        });
        this.catalogRequest = request;
        return request;
    }

    private async fetchCatalog(): Promise<CatalogEntry[]> {
        const items: CatalogEntry[] = [];
        const seen = new Set<string>();
        for (const { slug, group } of CATALOG_PAGES) {
            const entry = await this.fetchEntry("pages", `/p/${slug}.html`);
            if (!entry) continue;
            for (const item of this.parseCatalogPage(entry.content, group)) {
                if (seen.has(item.mangaId)) continue;
                seen.add(item.mangaId);
                items.push(item);
            }
        }

        this.catalogCache = { data: items, expiry: Date.now() + CATALOG_TTL };
        return items;
    }

    // ---- detalles ----

    // La cabecera de la página (todo lo anterior al primer enlace de capítulo)
    // trae portada, títulos alternativos y sinopsis.
    private headerHtml(content: string): string {
        const firstChapter = content.search(
            /href=["'][^"']*(?:animerikosuper|animeshoy12)\.blogspot\.com\/\d{4}\//,
        );
        return firstChapter > 0 ? content.slice(0, firstChapter) : content.slice(0, 6000);
    }

    private headerText(html: string): string {
        const withBreaks = html
            .replace(/<br\s*\/?>/gi, "\n")
            .replace(/<\/(p|div|h[1-6]|li)>/gi, "\n");
        return cheerio
            .load(withBreaks)
            .root()
            .text()
            .replace(/ /g, " ")
            .replace(/[ \t]+/g, " ")
            .replace(/\n{2,}/g, "\n")
            .trim();
    }

    private parseHeader(content: string): { synopsis: string; secondaryTitles: string[] } {
        const text = this.headerText(this.headerHtml(content));

        const altMatch = text.match(/t[ií]tulos?\s+alternativos?\s*:?/i);
        const synMatch = text.match(/sinopsis\s*:?/i);

        let secondaryTitles: string[] = [];
        if (altMatch?.index !== undefined) {
            const start = altMatch.index + altMatch[0].length;
            const end = synMatch?.index !== undefined && synMatch.index > start
                ? synMatch.index
                : text.length;
            secondaryTitles = text
                .slice(start, end)
                .split("\n")
                .map((line) => line.replace(/^[\s-–—*•]+/, "").trim())
                // Las cabeceras de sección ("VOLUMEN 4", "TODOS LOS VOLÚMENES")
                // cierran el bloque de títulos alternativos.
                .filter((line) => !/^(?:volumen|vol\.?|todos\s+los|cap[ií]tulos?|parte)\b/i.test(line))
                .map((line) => this.stripSuffix(line))
                .filter((line) => line.length > 2 && line.length < 120);
        }

        let synopsis = "";
        if (synMatch?.index !== undefined) {
            synopsis = text.slice(synMatch.index + synMatch[0].length).trim();
        } else if (altMatch?.index === undefined) {
            synopsis = text;
        }
        synopsis = synopsis.replace(/\n{2,}/g, "\n\n").trim();

        return { synopsis, secondaryTitles };
    }

    async getMangaDetails(mangaId: string): Promise<SourceManga> {
        const entry = await this.getNovelPage(mangaId);
        const { synopsis, secondaryTitles } = this.parseHeader(entry.content);

        // La portada es la primera imagen de la página; la miniatura del feed
        // sólo existe a 72 px recortados.
        const headerImage = cheerio.load(this.headerHtml(entry.content))("img").first().attr("src");
        const thumbnailUrl = this.resizeImage(headerImage ?? entry.thumbnail);

        return {
            mangaId,
            mangaInfo: {
                primaryTitle: this.cleanTitle(entry.title),
                secondaryTitles,
                thumbnailUrl,
                synopsis: synopsis || "Sin descripción disponible.",
                contentRating: ContentRating.MATURE,
                contentType: "novel",
                shareUrl: `${WEB_URL}/p/${mangaId}.html`,
            },
        };
    }

    // ---- capítulos ----

    private linkText(html: string): string {
        return html
            .replace(/<[^>]+>/g, "")
            .replace(/&nbsp;|\u00a0/g, " ")
            .replace(/\s+/g, " ")
            .trim();
    }

    // Enlaces a capítulos del índice, en el orden en que aparecen.
    private indexLinks(content: string): IndexLink[] {
        const links: IndexLink[] = [];
        const byId = new Map<string, IndexLink>();

        // Algunas novelas se ordenan por volúmenes y reinician la numeración en
        // cada uno. Se recorren enlaces y cabeceras "VOLUMEN N" en un solo paso
        // para saber a qué volumen pertenece cada capítulo. La alternativa del
        // anchor se prueba primero, así un "volumen" dentro del texto de un
        // enlace no se confunde con una cabecera.
        const token = /<a\b[^>]*?href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>|volumen\s*(?:<[^>]+>\s*)*(\d+)/gi;

        let volume: number | undefined;
        let previous: IndexLink | undefined;
        let previousEnd = 0;
        let match: RegExpExecArray | null;

        while ((match = token.exec(content)) !== null) {
            const gap = this.linkText(content.slice(previousEnd, match.index));
            previousEnd = token.lastIndex;
            if (match[3] !== undefined) {
                volume = parseInt(match[3], 10);
                previous = undefined;
                continue;
            }

            const chapterId = this.postIdFromUrl(match[1] ?? "");
            const text = this.linkText(match[2] ?? "");
            let link = chapterId ? byId.get(chapterId) : undefined;
            if (link) {
                // Un número puede venir partido en dos enlaces seguidos al mismo capítulo ("6" y "6" → 66).
                if (link === previous && !gap) link.text += text;
                else if (!link.text) link.text = text;
            } else if (chapterId) {
                link = { chapterId, text, volume };
                byId.set(chapterId, link);
                links.push(link);
            }
            previous = link;
        }
        return links;
    }

    // El número va en el texto del enlace ("... Capitulo 400", "652 - 653 - 654", "96.2"); la URL
    // solo sirve de respaldo: pierde el punto decimal y las entradas recientes acaban en sufijos
    // de Blogger (…_58.html).
    private chapterNumber(link: IndexLink): number | undefined {
        const match =
            link.text.match(/cap[ií]tulos?\s*[:#-]?\s*(\d+(?:[.,]\d+)?)/i) ??
            link.text.match(/(\d+(?:[.,]\d+)?)/) ??
            link.chapterId.match(/-(\d+(?:\.\d+)?)$/);
        return match ? parseFloat(match[1]!.replace(",", ".")) : undefined;
    }

    // Posiciones de los capítulos de la historia principal: la serie creciente más larga. Deja fuera
    // las erratas del índice y los bloques que vuelven a empezar en 1.
    private mainSequence(numbers: (number | undefined)[]): Set<number> {
        const length: number[] = [];
        const previous: number[] = [];
        let end = -1;
        for (const [i, number] of numbers.entries()) {
            length[i] = 0;
            if (number === undefined) continue;
            length[i] = 1;
            for (let j = 0; j < i; j++) {
                if (length[j]! >= length[i]! && numbers[j]! < number) {
                    length[i] = length[j]! + 1;
                    previous[i] = j;
                }
            }
            const best = length[end] ?? 0;
            if (length[i]! > best || (length[i] === best && number < numbers[end]!)) end = i;
        }

        const main = new Set<number>();
        for (let i: number | undefined = end; i !== undefined && i >= 0; i = previous[i]) main.add(i);
        return main;
    }

    // Lo que no es de la historia principal se titula con el nombre de su bloque y el número que
    // lleva en él. El texto del enlace manda sobre la URL.
    private sideTitle(link: IndexLink, number: number | undefined, labels: typeof SIDE_LABELS): string {
        const labelIn = (text: string) => labels.find(([pattern]) => pattern.test(text))?.[1];
        const label = labelIn(link.text) ?? labelIn(link.chapterId);
        if (number === undefined) return label ?? "Extra";
        return `${label ?? (PART_TWO.test(link.chapterId) ? "Parte II · Capítulo" : "Extra · Capítulo")} ${number}`;
    }

    // Numera los capítulos de un volumen (o de toda la novela, si no va por volúmenes).
    private numberChapters(links: IndexLink[], labels: typeof SIDE_LABELS, sourceManga: SourceManga): Chapter[] {
        // undefined: extras, epílogos… y lo que no lleva número
        const numbers = links.map((link) =>
            labels.some(([pattern]) => pattern.test(link.text)) ? undefined : this.chapterNumber(link),
        );
        const main = this.mainSequence(numbers);
        const first = numbers[Math.min(...main)] ?? 0;
        const final = numbers[Math.max(...main)] ?? 0;

        // El índice va en orden de lectura, pero los extras y las segundas partes vuelven a empezar en 1:
        // ordenados por número se mezclarían con el 1, el 2 y el 3 de la historia principal. Se numeran justo
        // detrás del capítulo al que siguen (256.01, 256.02…). Un número fuera del rango de la historia
        // principal (una errata, un enlace al último capítulo encima de la lista) no choca y se respeta.
        let last: number | undefined;
        const chapters = links.map((link, i): Chapter => {
            const own = numbers[i];
            const number = own ?? this.chapterNumber(link);
            let title = this.sideTitle(link, number, labels);
            let chapNum = last === undefined ? (number ?? 0) : Math.round((last + 0.01) * 100) / 100;
            if (own !== undefined && (main.has(i) || own < first || own > final)) {
                title = `Capítulo ${own}`;
                chapNum = own;
            }
            if (own === undefined || (own >= first && own <= final)) last = chapNum;
            if (/pr[óo]logo/i.test(`${link.text} ${link.chapterId}`)) title = "Prólogo";

            return {
                chapterId: link.chapterId,
                sourceManga,
                title: link.volume === undefined ? title : `Vol. ${link.volume} · ${title}`,
                chapNum,
                volume: link.volume,
                langCode: "es",
            };
        });
        return chapters.sort((a, b) => a.chapNum - b.chapNum);
    }

    async getChapters(sourceManga: SourceManga): Promise<Chapter[]> {
        const entry = await this.getNovelPage(sourceManga.mangaId);
        const links = this.indexLinks(entry.content);
        if (links.length === 0) {
            throw new Error(`No se encontraron capítulos para ${sourceManga.mangaId}`);
        }

        // Una etiqueta que sale en casi todos los enlaces es del título de la novela ("… Love Story")
        const labels = SIDE_LABELS.filter(
            ([pattern]) => links.filter((l) => pattern.test(`${l.text} ${l.chapterId}`)).length < links.length * 0.9,
        );
        const volumes = [...new Set(links.map((link) => link.volume))];
        return volumes
            .flatMap((volume) => this.numberChapters(links.filter((l) => l.volume === volume), labels, sourceManga))
            .reverse();
    }

    // ---- lector de novela ----

    // Sólo se conservan las etiquetas de texto y las imágenes. Se descartan los
    // atributos: el blog trae estilos en línea (color negro, fondos fijos,
    // residuos de Dark Reader) que resultan ilegibles en el tema oscuro.
    private readonly allowedTags = new Set([
        "p", "br", "b", "strong", "i", "em", "u", "s", "blockquote", "hr",
        "h1", "h2", "h3", "h4", "h5", "h6", "ul", "ol", "li", "img", "figure",
    ]);

    // Contenedores que marcan fin de párrafo: al desenvolverlos hay que dejar un
    // salto, o los párrafos consecutivos quedarían pegados.
    private readonly blockTags = new Set([
        "div", "section", "article", "center", "header", "footer", "main",
        "aside", "table", "tbody", "tr", "td", "pre",
    ]);

    private sanitizeChapterHtml(html: string): string {
        const $ = cheerio.load(html);

        // <template> va fuera sí o sí: su contenido cuelga de un nodo aparte que
        // el recorrido de más abajo no visita y saldría sin sanear.
        $("script, style, noscript, iframe, template, ins, form, button, svg").remove();

        // Los enlaces de navegación (anterior/siguiente/índice) no sirven dentro
        // del lector; el resto se desenvuelve para conservar el texto.
        $("a").each((_, element) => {
            const node = $(element);
            const text = node.text().replace(/\s+/g, " ").trim();
            const isNav =
                node.find("img").length === 0 &&
                /^(cap[ií]tulo\s*)?(anterior|siguiente|previo|next|prev|[«»<>|\s-]*)$/i.test(text);
            if (isNav) node.remove();
            else node.replaceWith(node.contents());
        });

        $("body *").each((_, element) => {
            const node = $(element);
            const tag = (element as { tagName?: string }).tagName?.toLowerCase() ?? "";

            if (tag === "img") {
                // Solo imágenes https (con upgrade de las rutas protocol-relative
                // del propio Blogger); data:, http: y demás esquemas se descartan.
                let src = (node.attr("src") ?? "").trim();
                if (src.startsWith("//")) src = "https:" + src;
                // Un espacio o un apóstrofo tras el host de una URL escrita a mano no pasan
                // la barrera final: se codifican en vez de perder la imagen.
                src = src.replace(
                    /^(https:\/\/[^/?#]*)([\s\S]*)$/,
                    (_match, origin: string, rest: string) => origin + rest.replace(/ /g, "%20").replace(/'/g, "%27"),
                );
                // Una URL sin host no carga nada, y una URL o un alt con <, > o comillas
                // romperían el XML del lector.
                if (!isReaderImageUrl(src)) {
                    node.remove();
                    return;
                }
                const alt = (node.attr("alt") ?? "").replace(/[<>"]/g, "");
                for (const name of Object.keys(node.attr() ?? {})) node.removeAttr(name);
                node.attr("src", src);
                if (alt) node.attr("alt", alt);
                return;
            }

            for (const name of Object.keys(node.attr() ?? {})) node.removeAttr(name);

            // div/span/font sólo aportan estilo: se sustituyen por su contenido.
            if (!this.allowedTags.has(tag)) {
                if (this.blockTags.has(tag)) node.after("<br>");
                node.replaceWith(node.contents());
            }
        });

        return this.buildParagraphs($);
    }

    // Etiquetas que ya forman bloque y no deben acabar dentro de un <p>.
    private readonly standaloneTags = new Set([
        "h1", "h2", "h3", "h4", "h5", "h6", "blockquote", "hr", "ul", "ol", "figure", "p", "img",
    ]);

    // El lector ignora los <br/>: sin <p> reales el capítulo se muestra como un
    // muro de texto con las frases pegadas ("nueva.Pensé en Fox"). Se agrupan los
    // nodos entre saltos en párrafos de verdad. Se mueven nodos enteros, así que
    // nunca se parte una etiqueta en línea por la mitad.
    private buildParagraphs($: cheerio.CheerioAPI): string {
        const blocks: string[] = [];
        let buffer: string[] = [];

        const flush = () => {
            const inner = buffer.join("").trim();
            buffer = [];
            if (!inner) return;
            // Descarta párrafos que sólo traen espacios o &nbsp;
            const bare = inner.replace(/<[^>]+>/g, "").replace(/&nbsp;|&#160;|\s/g, "");
            if (bare) blocks.push(`<p>${inner}</p>`);
        };

        for (const node of $("body").contents().toArray()) {
            const tag = (node as { tagName?: string }).tagName?.toLowerCase() ?? "";

            if (tag === "br") {
                flush();
                continue;
            }
            if (this.standaloneTags.has(tag)) {
                flush();
                blocks.push($.html(node));
                continue;
            }
            buffer.push($.html(node));
        }
        flush();

        // El salto de línea entre bloques es inocuo al maquetar (el espacio en
        // blanco se colapsa), pero separa las frases si el lector, en vez de
        // maquetar, extrae el texto plano.
        return blocks.join("\n");
    }

    async getChapterDetails(chapter: Chapter): Promise<ChapterDetails> {
        const path = chapter.chapterId.replace(`${SECOND_BLOG}/`, "");
        const blog = path === chapter.chapterId ? WEB_URL : `https://${SECOND_BLOG}.blogspot.com`;
        const entry = await this.fetchEntry("posts", `/${path}.html`, blog);
        if (!entry) throw new Error(`No se encontró el capítulo: ${chapter.chapterId}`);

        const body = this.sanitizeChapterHtml(entry.content);
        // Sin texto ni imágenes no hay nada que leer: mejor un error claro que
        // un capítulo en blanco con sólo el título. Se mira lo que de verdad llega
        // al lector.
        if (!hasReadableContent(enforceReaderMarkup(toXmlSafe(body)))) {
            throw new Error(`El capítulo no tiene contenido legible: ${chapter.chapterId}`);
        }

        const heading = entry.title ? `<h2>${escapeXml(entry.title)}</h2>` : "";

        return {
            id: chapter.chapterId,
            mangaId: chapter.sourceManga.mangaId,
            type: "html",
            // El <div> envolvente es obligatorio: XML admite una única raíz.
            // Y el xmlns no es decorativo: el lector parsea esto como XML, y sin
            // declarar XHTML no aplica la hoja de estilos de HTML, así que <p>
            // computa display:inline y el capítulo sale como un muro de texto.
            html: enforceReaderMarkup(
                toXmlSafe(`<div xmlns="http://www.w3.org/1999/xhtml">${heading}\n${body}</div>`),
            ),
        };
    }

    // ---- búsqueda ----

    async getSearchResults(
        query: SearchQuery<Metadata>,
        _metadata: Metadata | undefined,
    ): Promise<PagedResults<SearchResultItem>> {
        // El teclado deja un espacio al final cuando autocompleta
        const term = this.normalize(query.title ?? "").replace(/\s+/g, " ").trim();
        const catalog = await this.getCatalog();

        const items: SearchResultItem[] = catalog
            .filter((entry) => !term || this.normalize(entry.title).includes(term) ||
                this.normalize(entry.mangaId.replace(/-/g, " ")).includes(term))
            .map((entry) => ({
                mangaId: entry.mangaId,
                title: entry.title,
                imageUrl: entry.cover,
                // Sin contentRating explícito la app marca el ítem como "Unknown"
                // y difumina la portada.
                contentRating: ContentRating.MATURE,
            }));

        return { items, metadata: undefined };
    }

    // ---- discover ----

    async getDiscoverSections(): Promise<DiscoverSection[]> {
        return [
            { id: "destacadas", title: "Destacadas", type: DiscoverSectionType.featured },
            { id: "coreanas", title: "Novelas coreanas", type: DiscoverSectionType.simpleCarousel },
            { id: "japonesas", title: "Novelas japonesas", type: DiscoverSectionType.simpleCarousel },
            { id: "todas", title: "Todas las novelas", type: DiscoverSectionType.simpleCarousel },
        ];
    }

    async getDiscoverSectionItems(
        section: DiscoverSection,
        metadata: Metadata | undefined,
    ): Promise<PagedResults<DiscoverSectionItem>> {
        const catalog = await this.getCatalog();
        const page = (metadata as TopcurMetadata | undefined)?.page ?? 1;

        if (section.id === "destacadas") {
            const items: DiscoverSectionItem[] = catalog.slice(0, 12).map((entry) => ({
                type: "featuredCarouselItem" as const,
                mangaId: entry.mangaId,
                imageUrl: entry.cover,
                title: entry.title,
                contentRating: ContentRating.MATURE,
            }));
            return { items, metadata: undefined };
        }

        const pool =
            section.id === "todas"
                ? catalog
                : catalog.filter((entry) => entry.group === section.id);

        const start = (page - 1) * DISCOVER_PER_PAGE;
        const slice = pool.slice(start, start + DISCOVER_PER_PAGE);
        const items: DiscoverSectionItem[] = slice.map((entry) => ({
            type: "simpleCarouselItem" as const,
            mangaId: entry.mangaId,
            imageUrl: entry.cover,
            title: entry.title,
            contentRating: ContentRating.MATURE,
        }));

        const hasNext = start + DISCOVER_PER_PAGE < pool.length;
        return { items, metadata: hasNext ? { page: page + 1 } : undefined };
    }
}

export const Topcur = new TopcurExtension();
