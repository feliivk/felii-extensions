(function(f){if(typeof exports==="object"&&typeof module!=="undefined"){module.exports=f()}else if(typeof define==="function"&&define.amd){define([],f)}else{var g;if(typeof window!=="undefined"){g=window}else if(typeof global!=="undefined"){g=global}else if(typeof self!=="undefined"){g=self}else{g=this}g.Sources = f()}})(function(){var define,module,exports;return (function(){function r(e,n,t){function o(i,f){if(!n[i]){if(!e[i]){var c="function"==typeof require&&require;if(!f&&c)return c(i,!0);if(u)return u(i,!0);var a=new Error("Cannot find module '"+i+"'");throw a.code="MODULE_NOT_FOUND",a}var p=n[i]={exports:{}};e[i][0].call(p.exports,function(r){var n=e[i][1][r];return o(n||r)},p,p.exports,r,e,n,t)}return n[i].exports}for(var u="function"==typeof require&&require,i=0;i<t.length;i++)o(t[i]);return o}return r})()({1:[function(require,module,exports){
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.BadgeColor = void 0;
var BadgeColor;
(function (BadgeColor) {
    BadgeColor["BLUE"] = "default";
    BadgeColor["GREEN"] = "success";
    BadgeColor["GREY"] = "info";
    BadgeColor["YELLOW"] = "warning";
    BadgeColor["RED"] = "danger";
})(BadgeColor = exports.BadgeColor || (exports.BadgeColor = {}));

},{}],2:[function(require,module,exports){
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });

},{}],3:[function(require,module,exports){
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.HomeSectionType = void 0;
var HomeSectionType;
(function (HomeSectionType) {
    HomeSectionType["singleRowNormal"] = "singleRowNormal";
    HomeSectionType["singleRowLarge"] = "singleRowLarge";
    HomeSectionType["doubleRow"] = "doubleRow";
    HomeSectionType["featured"] = "featured";
})(HomeSectionType = exports.HomeSectionType || (exports.HomeSectionType = {}));

},{}],4:[function(require,module,exports){
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });

},{}],5:[function(require,module,exports){
"use strict";
/**
 * Request objects hold information for a particular source (see sources for example)
 * This allows us to to use a generic api to make the calls against any source
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.urlEncodeObject = exports.convertTime = exports.Source = void 0;
/**
* @deprecated Use {@link PaperbackExtensionBase}
*/
class Source {
    constructor(cheerio) {
        this.cheerio = cheerio;
    }
    /**
     * @deprecated use {@link Source.getSearchResults getSearchResults} instead
     */
    searchRequest(query, metadata) {
        return this.getSearchResults(query, metadata);
    }
    /**
     * @deprecated use {@link Source.getSearchTags} instead
     */
    async getTags() {
        // @ts-ignore
        return this.getSearchTags?.();
    }
}
exports.Source = Source;
// Many sites use '[x] time ago' - Figured it would be good to handle these cases in general
function convertTime(timeAgo) {
    let time;
    let trimmed = Number((/\d*/.exec(timeAgo) ?? [])[0]);
    trimmed = (trimmed == 0 && timeAgo.includes('a')) ? 1 : trimmed;
    if (timeAgo.includes('minutes')) {
        time = new Date(Date.now() - trimmed * 60000);
    }
    else if (timeAgo.includes('hours')) {
        time = new Date(Date.now() - trimmed * 3600000);
    }
    else if (timeAgo.includes('days')) {
        time = new Date(Date.now() - trimmed * 86400000);
    }
    else if (timeAgo.includes('year') || timeAgo.includes('years')) {
        time = new Date(Date.now() - trimmed * 31556952000);
    }
    else {
        time = new Date(Date.now());
    }
    return time;
}
exports.convertTime = convertTime;
/**
 * When a function requires a POST body, it always should be defined as a JsonObject
 * and then passed through this function to ensure that it's encoded properly.
 * @param obj
 */
function urlEncodeObject(obj) {
    let ret = {};
    for (const entry of Object.entries(obj)) {
        ret[encodeURIComponent(entry[0])] = encodeURIComponent(entry[1]);
    }
    return ret;
}
exports.urlEncodeObject = urlEncodeObject;

},{}],6:[function(require,module,exports){
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.ContentRating = exports.SourceIntents = void 0;
var SourceIntents;
(function (SourceIntents) {
    SourceIntents[SourceIntents["MANGA_CHAPTERS"] = 1] = "MANGA_CHAPTERS";
    SourceIntents[SourceIntents["MANGA_TRACKING"] = 2] = "MANGA_TRACKING";
    SourceIntents[SourceIntents["HOMEPAGE_SECTIONS"] = 4] = "HOMEPAGE_SECTIONS";
    SourceIntents[SourceIntents["COLLECTION_MANAGEMENT"] = 8] = "COLLECTION_MANAGEMENT";
    SourceIntents[SourceIntents["CLOUDFLARE_BYPASS_REQUIRED"] = 16] = "CLOUDFLARE_BYPASS_REQUIRED";
    SourceIntents[SourceIntents["SETTINGS_UI"] = 32] = "SETTINGS_UI";
})(SourceIntents = exports.SourceIntents || (exports.SourceIntents = {}));
/**
 * A content rating to be attributed to each source.
 */
var ContentRating;
(function (ContentRating) {
    ContentRating["EVERYONE"] = "EVERYONE";
    ContentRating["MATURE"] = "MATURE";
    ContentRating["ADULT"] = "ADULT";
})(ContentRating = exports.ContentRating || (exports.ContentRating = {}));

},{}],7:[function(require,module,exports){
"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __exportStar = (this && this.__exportStar) || function(m, exports) {
    for (var p in m) if (p !== "default" && !Object.prototype.hasOwnProperty.call(exports, p)) __createBinding(exports, m, p);
};
Object.defineProperty(exports, "__esModule", { value: true });
__exportStar(require("./Source"), exports);
__exportStar(require("./ByteArray"), exports);
__exportStar(require("./Badge"), exports);
__exportStar(require("./interfaces"), exports);
__exportStar(require("./SourceInfo"), exports);
__exportStar(require("./HomeSectionType"), exports);
__exportStar(require("./PaperbackExtensionBase"), exports);

},{"./Badge":1,"./ByteArray":2,"./HomeSectionType":3,"./PaperbackExtensionBase":4,"./Source":5,"./SourceInfo":6,"./interfaces":15}],8:[function(require,module,exports){
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });

},{}],9:[function(require,module,exports){
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });

},{}],10:[function(require,module,exports){
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });

},{}],11:[function(require,module,exports){
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });

},{}],12:[function(require,module,exports){
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });

},{}],13:[function(require,module,exports){
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });

},{}],14:[function(require,module,exports){
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });

},{}],15:[function(require,module,exports){
"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __exportStar = (this && this.__exportStar) || function(m, exports) {
    for (var p in m) if (p !== "default" && !Object.prototype.hasOwnProperty.call(exports, p)) __createBinding(exports, m, p);
};
Object.defineProperty(exports, "__esModule", { value: true });
__exportStar(require("./ChapterProviding"), exports);
__exportStar(require("./CloudflareBypassRequestProviding"), exports);
__exportStar(require("./HomePageSectionsProviding"), exports);
__exportStar(require("./MangaProgressProviding"), exports);
__exportStar(require("./MangaProviding"), exports);
__exportStar(require("./RequestManagerProviding"), exports);
__exportStar(require("./SearchResultsProviding"), exports);

},{"./ChapterProviding":8,"./CloudflareBypassRequestProviding":9,"./HomePageSectionsProviding":10,"./MangaProgressProviding":11,"./MangaProviding":12,"./RequestManagerProviding":13,"./SearchResultsProviding":14}],16:[function(require,module,exports){
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });

},{}],17:[function(require,module,exports){
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });

},{}],18:[function(require,module,exports){
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });

},{}],19:[function(require,module,exports){
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });

},{}],20:[function(require,module,exports){
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });

},{}],21:[function(require,module,exports){
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });

},{}],22:[function(require,module,exports){
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });

},{}],23:[function(require,module,exports){
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });

},{}],24:[function(require,module,exports){
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });

},{}],25:[function(require,module,exports){
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });

},{}],26:[function(require,module,exports){
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });

},{}],27:[function(require,module,exports){
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });

},{}],28:[function(require,module,exports){
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });

},{}],29:[function(require,module,exports){
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });

},{}],30:[function(require,module,exports){
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });

},{}],31:[function(require,module,exports){
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });

},{}],32:[function(require,module,exports){
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });

},{}],33:[function(require,module,exports){
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });

},{}],34:[function(require,module,exports){
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });

},{}],35:[function(require,module,exports){
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });

},{}],36:[function(require,module,exports){
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });

},{}],37:[function(require,module,exports){
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });

},{}],38:[function(require,module,exports){
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });

},{}],39:[function(require,module,exports){
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });

},{}],40:[function(require,module,exports){
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });

},{}],41:[function(require,module,exports){
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });

},{}],42:[function(require,module,exports){
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });

},{}],43:[function(require,module,exports){
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });

},{}],44:[function(require,module,exports){
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });

},{}],45:[function(require,module,exports){
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });

},{}],46:[function(require,module,exports){
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });

},{}],47:[function(require,module,exports){
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });

},{}],48:[function(require,module,exports){
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });

},{}],49:[function(require,module,exports){
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });

},{}],50:[function(require,module,exports){
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });

},{}],51:[function(require,module,exports){
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });

},{}],52:[function(require,module,exports){
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });

},{}],53:[function(require,module,exports){
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });

},{}],54:[function(require,module,exports){
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });

},{}],55:[function(require,module,exports){
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });

},{}],56:[function(require,module,exports){
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });

},{}],57:[function(require,module,exports){
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });

},{}],58:[function(require,module,exports){
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });

},{}],59:[function(require,module,exports){
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });

},{}],60:[function(require,module,exports){
"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __exportStar = (this && this.__exportStar) || function(m, exports) {
    for (var p in m) if (p !== "default" && !Object.prototype.hasOwnProperty.call(exports, p)) __createBinding(exports, m, p);
};
Object.defineProperty(exports, "__esModule", { value: true });
__exportStar(require("./DynamicUI/Exports/DUIBinding"), exports);
__exportStar(require("./DynamicUI/Exports/DUIForm"), exports);
__exportStar(require("./DynamicUI/Exports/DUIFormRow"), exports);
__exportStar(require("./DynamicUI/Exports/DUISection"), exports);
__exportStar(require("./DynamicUI/Rows/Exports/DUIButton"), exports);
__exportStar(require("./DynamicUI/Rows/Exports/DUIHeader"), exports);
__exportStar(require("./DynamicUI/Rows/Exports/DUIInputField"), exports);
__exportStar(require("./DynamicUI/Rows/Exports/DUILabel"), exports);
__exportStar(require("./DynamicUI/Rows/Exports/DUILink"), exports);
__exportStar(require("./DynamicUI/Rows/Exports/DUIMultilineLabel"), exports);
__exportStar(require("./DynamicUI/Rows/Exports/DUINavigationButton"), exports);
__exportStar(require("./DynamicUI/Rows/Exports/DUIOAuthButton"), exports);
__exportStar(require("./DynamicUI/Rows/Exports/DUISecureInputField"), exports);
__exportStar(require("./DynamicUI/Rows/Exports/DUISelect"), exports);
__exportStar(require("./DynamicUI/Rows/Exports/DUIStepper"), exports);
__exportStar(require("./DynamicUI/Rows/Exports/DUISwitch"), exports);
__exportStar(require("./Exports/ChapterDetails"), exports);
__exportStar(require("./Exports/Chapter"), exports);
__exportStar(require("./Exports/Cookie"), exports);
__exportStar(require("./Exports/HomeSection"), exports);
__exportStar(require("./Exports/IconText"), exports);
__exportStar(require("./Exports/MangaInfo"), exports);
__exportStar(require("./Exports/MangaProgress"), exports);
__exportStar(require("./Exports/PartialSourceManga"), exports);
__exportStar(require("./Exports/MangaUpdates"), exports);
__exportStar(require("./Exports/PBCanvas"), exports);
__exportStar(require("./Exports/PBImage"), exports);
__exportStar(require("./Exports/PagedResults"), exports);
__exportStar(require("./Exports/RawData"), exports);
__exportStar(require("./Exports/Request"), exports);
__exportStar(require("./Exports/SourceInterceptor"), exports);
__exportStar(require("./Exports/RequestManager"), exports);
__exportStar(require("./Exports/Response"), exports);
__exportStar(require("./Exports/SearchField"), exports);
__exportStar(require("./Exports/SearchRequest"), exports);
__exportStar(require("./Exports/SourceCookieStore"), exports);
__exportStar(require("./Exports/SourceManga"), exports);
__exportStar(require("./Exports/SecureStateManager"), exports);
__exportStar(require("./Exports/SourceStateManager"), exports);
__exportStar(require("./Exports/Tag"), exports);
__exportStar(require("./Exports/TagSection"), exports);
__exportStar(require("./Exports/TrackedMangaChapterReadAction"), exports);
__exportStar(require("./Exports/TrackerActionQueue"), exports);

},{"./DynamicUI/Exports/DUIBinding":17,"./DynamicUI/Exports/DUIForm":18,"./DynamicUI/Exports/DUIFormRow":19,"./DynamicUI/Exports/DUISection":20,"./DynamicUI/Rows/Exports/DUIButton":21,"./DynamicUI/Rows/Exports/DUIHeader":22,"./DynamicUI/Rows/Exports/DUIInputField":23,"./DynamicUI/Rows/Exports/DUILabel":24,"./DynamicUI/Rows/Exports/DUILink":25,"./DynamicUI/Rows/Exports/DUIMultilineLabel":26,"./DynamicUI/Rows/Exports/DUINavigationButton":27,"./DynamicUI/Rows/Exports/DUIOAuthButton":28,"./DynamicUI/Rows/Exports/DUISecureInputField":29,"./DynamicUI/Rows/Exports/DUISelect":30,"./DynamicUI/Rows/Exports/DUIStepper":31,"./DynamicUI/Rows/Exports/DUISwitch":32,"./Exports/Chapter":33,"./Exports/ChapterDetails":34,"./Exports/Cookie":35,"./Exports/HomeSection":36,"./Exports/IconText":37,"./Exports/MangaInfo":38,"./Exports/MangaProgress":39,"./Exports/MangaUpdates":40,"./Exports/PBCanvas":41,"./Exports/PBImage":42,"./Exports/PagedResults":43,"./Exports/PartialSourceManga":44,"./Exports/RawData":45,"./Exports/Request":46,"./Exports/RequestManager":47,"./Exports/Response":48,"./Exports/SearchField":49,"./Exports/SearchRequest":50,"./Exports/SecureStateManager":51,"./Exports/SourceCookieStore":52,"./Exports/SourceInterceptor":53,"./Exports/SourceManga":54,"./Exports/SourceStateManager":55,"./Exports/Tag":56,"./Exports/TagSection":57,"./Exports/TrackedMangaChapterReadAction":58,"./Exports/TrackerActionQueue":59}],61:[function(require,module,exports){
"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __exportStar = (this && this.__exportStar) || function(m, exports) {
    for (var p in m) if (p !== "default" && !Object.prototype.hasOwnProperty.call(exports, p)) __createBinding(exports, m, p);
};
Object.defineProperty(exports, "__esModule", { value: true });
__exportStar(require("./generated/_exports"), exports);
__exportStar(require("./base/index"), exports);
__exportStar(require("./compat/DyamicUI"), exports);

},{"./base/index":7,"./compat/DyamicUI":16,"./generated/_exports":60}],62:[function(require,module,exports){
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.ManhwaWeb = exports.ManhwaWebInfo = void 0;
const types_1 = require("@paperback/types");
// URLs Base
// El backend dejó de servirse desde Railway (manhwawebbackend-production.up.railway.app)
// y ahora vive en api.manhwaweb.com. Mismos endpoints y mismo formato de respuesta.
const API_URL = "https://api.manhwaweb.com";
const WEB_URL = "https://manhwaweb.com";
// Constantes reutilizables
const FALLBACK_COVER = "https://placehold.co/400x600.png?text=No+Cover";
const USER_AGENT = "Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 Mobile/15E148 Safari/604.1";
const SEE_CACHE_TTL = 60000; // 1 min
const SEE_CACHE_MAX = 50;
exports.ManhwaWebInfo = {
    version: '1.3.1',
    name: 'ManhwaWeb',
    icon: 'icon.png',
    author: 'Felii',
    authorWebsite: 'https://github.com/feliivk',
    description: 'Lectura directa desde ManhwaWeb con API rápida',
    contentRating: types_1.ContentRating.MATURE,
    websiteBaseURL: WEB_URL,
    intents: types_1.SourceIntents.MANGA_CHAPTERS | types_1.SourceIntents.HOMEPAGE_SECTIONS
};
class ManhwaWeb extends types_1.Source {
    constructor() {
        super(...arguments);
        this.requestManager = createRequestManager({
            requestsPerSecond: 3,
            requestTimeout: 20000,
            interceptor: {
                interceptRequest: async (request) => {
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
                interceptResponse: async (response) => {
                    return response;
                },
            },
        });
        // Caché del endpoint /manhwa/see/{id}, compartido por getMangaDetails y getChapters
        this.seeCache = new Map();
    }
    // --- Helpers ---
    // Petición GET + validación de status + parseo JSON (centraliza el manejo de errores)
    async fetchJson(url) {
        const request = createRequestObject({ url, method: "GET" });
        const response = await this.requestManager.schedule(request, 1);
        if (response.status < 200 || response.status >= 300) {
            throw new Error(`La petición falló (${response.status}): ${url}`);
        }
        try {
            return JSON.parse(response.data);
        }
        catch (e) {
            throw new Error(`Error al parsear JSON de ${url}: ${e}`);
        }
    }
    // Obtiene el detalle de una obra con caché (evita dos llamadas al abrir un manga)
    async getSee(mangaId) {
        const now = Date.now();
        const cached = this.seeCache.get(mangaId);
        if (cached && cached.expiry > now)
            return cached.data;
        const data = await this.fetchJson(`${API_URL}/manhwa/see/${mangaId}`);
        if (this.seeCache.size >= SEE_CACHE_MAX)
            this.seeCache.clear();
        this.seeCache.set(mangaId, { data, expiry: now + SEE_CACHE_TTL });
        return data;
    }
    getIdFromItem(item) {
        return item.real_id || item._id || item.id_manhwa || (item.link ? item.link.split('/').filter(Boolean).pop() ?? "" : "") || "";
    }
    pickTitle(item) {
        return item.the_real_name || item.name_esp || item._name || item.name || item.name_manhwa || "Sin título";
    }
    pickImage(item) {
        return item._imagen || item.imagen || item.img || FALLBACK_COVER;
    }
    buildTile(id, item) {
        return createMangaTile({
            id,
            title: createIconText({ text: this.pickTitle(item) }),
            image: this.pickImage(item)
        });
    }
    joinCreators(list) {
        if (!Array.isArray(list))
            return "";
        return list
            .map((c) => (c?.name ?? "").trim())
            .filter((n) => n.length > 0)
            .join(", ");
    }
    // Últimos capítulos subidos. El backend nuevo los expone en /latest/new-manhwa
    // (ids en `id_rel`); si ese endpoint fallara se recurre al bloque `manhwas`
    // de /manhwa/nuevos (ids en `id_manhwa`).
    async getLatestUpdates(fallback) {
        let list = [];
        try {
            const data = await this.fetchJson(`${API_URL}/latest/new-manhwa`);
            list = data.manhwas?.manhwas_esp ?? [];
        }
        catch {
            list = fallback?.manhwas?.manhwas_esp ?? [];
        }
        const seen = new Set();
        return list
            .map((item) => ({ ...item, create: item.create ? new Date(item.create).getTime() || 0 : 0 }))
            .sort((a, b) => b.create - a.create)
            .filter((item) => {
            const id = item.id_rel || item.id_manhwa || '';
            if (!id || seen.has(id))
                return false;
            seen.add(id);
            return true;
        });
    }
    // Mapea el estado textual de la API al enum numérico de Paperback
    mapStatus(statusText) {
        const s = (statusText || "").toLowerCase();
        if (s.includes("finalizado"))
            return 1; // COMPLETED
        if (s.includes("pausado"))
            return 2; // HIATUS
        return 0; // ONGOING
    }
    // 1. Detalles del manga
    async getMangaDetails(mangaId) {
        const data = await this.getSee(mangaId);
        const title = this.pickTitle(data);
        const image = data._imagen || FALLBACK_COVER;
        const desc = data._sinopsis || "Sin descripción disponible.";
        const author = this.joinCreators(data.autor) || data._extras?.autores?.join(', ') || "Desconocido";
        const artist = this.joinCreators(data.artista) || undefined;
        const tags = [];
        if (Array.isArray(data._categoris)) {
            for (const cat of data._categoris) {
                const key = Object.keys(cat)[0];
                if (key)
                    tags.push(createTag({ id: key, label: cat[key] ?? key, type: 'blue' }));
            }
        }
        if (data._demografi)
            tags.push(createTag({ id: data._demografi, label: data._demografi.toUpperCase(), type: 'green' }));
        if (data._tipo)
            tags.push(createTag({ id: data._tipo, label: data._tipo.toUpperCase(), type: 'yellow' }));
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
    async getChapters(mangaId) {
        const data = await this.getSee(mangaId);
        const rawChapters = data.chapters ?? [];
        const chapters = [];
        for (const ch of rawChapters) {
            let chId = "";
            const espLink = ch.link ?? ch.versions?.find((v) => v.link)?.link;
            const link = espLink ?? ch.link_raw;
            if (link) {
                chId = link.split('/').filter(Boolean).pop() ?? "";
            }
            if (!chId)
                chId = `${mangaId}-${ch.chapter}_01`;
            const created = ch.create ?? ch.versions?.[0]?.create;
            const isRaw = !espLink && !!ch.link_raw;
            chapters.push(createChapter({
                id: chId,
                mangaId: mangaId,
                name: isRaw ? `Capítulo ${ch.chapter} (Raw)` : `Capítulo ${ch.chapter}`,
                chapNum: parseFloat(String(ch.chapter)) || 0,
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
    readerIds(mangaId, chapterId) {
        // `{slug}-{capítulo}_{versión}`: el slug puede traer `-`, el resto no
        const dash = chapterId.lastIndexOf('-');
        if (dash <= 0 || chapterId.startsWith(`${mangaId}-`))
            return [chapterId];
        return [`${mangaId}${chapterId.slice(dash)}`, chapterId];
    }
    // 3. Páginas del capítulo
    async getChapterDetails(mangaId, chapterId) {
        let data;
        for (const id of this.readerIds(mangaId, chapterId)) {
            try {
                data = await this.fetchJson(`${API_URL}/chapters/see_new/${id}`);
                break;
            }
            catch {
                // siguiente candidato
            }
        }
        data ??= await this.fetchJson(`${API_URL}/chapters/see/${chapterId}`);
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
    async getSearchResults(query, metadata) {
        const page = metadata?.page ?? 0;
        const term = encodeURIComponent(query.title ?? "");
        const url = `${API_URL}/manhwa/library?buscar=${term}&estado=&tipo=&erotico=&demografia=&order_item=alfabetico&order_dir=desc&page=${page}&generes=`;
        const data = await this.fetchJson(url);
        const results = data.data ?? [];
        const tiles = results.map((item) => this.buildTile(this.getIdFromItem(item), item));
        return createPagedResults({
            results: tiles,
            metadata: data.next ? { page: page + 1 } : undefined
        });
    }
    // 5. Secciones de la página principal (/manhwa/nuevos)
    async getHomePageSections(sectionCallback) {
        const data = await this.fetchJson(`${API_URL}/manhwa/nuevos`);
        // Nuevas Obras
        const newSection = createHomeSection({
            id: 'new_works',
            title: 'Nuevas Obras',
            type: types_1.HomeSectionType.singleRowNormal,
            view_more: false
        });
        sectionCallback(newSection);
        newSection.items = (data.utimos_mangas_creados ?? []).map((item) => this.buildTile(this.getIdFromItem(item), item));
        sectionCallback(newSection);
        // Nuevas Obras +18 (el sitio las separa ahora en utimos_mangas_creados_18)
        const new18Section = createHomeSection({
            id: 'new_works_18',
            title: 'Nuevas Obras +18',
            type: types_1.HomeSectionType.singleRowNormal,
            view_more: false
        });
        sectionCallback(new18Section);
        new18Section.items = (data.utimos_mangas_creados_18 ?? []).map((item) => this.buildTile(this.getIdFromItem(item), item));
        sectionCallback(new18Section);
        // Lo más leído
        const popularSection = createHomeSection({
            id: 'popular',
            title: 'Lo más leído',
            type: types_1.HomeSectionType.singleRowLarge,
            view_more: false
        });
        sectionCallback(popularSection);
        popularSection.items = (data.top?.manhwas_esp ?? []).map((item) => this.buildTile(this.getIdFromItem(item), item));
        sectionCallback(popularSection);
        // Nuevos Capítulos (deduplicado por manga)
        const latestSection = createHomeSection({
            id: 'latest_updates',
            title: 'Nuevos Capítulos',
            type: types_1.HomeSectionType.singleRowNormal,
            view_more: false
        });
        sectionCallback(latestSection);
        latestSection.items = (await this.getLatestUpdates(data))
            .map((item) => this.buildTile(item.id_rel || item.id_manhwa || '', item));
        sectionCallback(latestSection);
    }
}
exports.ManhwaWeb = ManhwaWeb;

},{"@paperback/types":61}]},{},[62])(62)
});
