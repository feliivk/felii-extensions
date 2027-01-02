// Lector del CMS que comparten VortexScans, HiveToons y NyxScans.
import type { CheerioAPI } from "cheerio";

import { encodeUrl } from "./net";

// Cada página es una <figure class="image-container"> dentro del contenedor del lector; exigirla
// deja fuera los anuncios que el sitio intercala. `data-reader-page-image` es la marca anterior:
// Vortex y Nyx la quitaron en dic 2026 y HiveToons aún la trae.
const PAGE_IMAGES = ".comic-images-wrapper figure.image-container img, img[data-reader-page-image]";

/** URLs de las páginas de un capítulo, en orden; [] si está bloqueado o el lector cambió. */
export function readerPages($: CheerioAPI): string[] {
    const pages: string[] = [];
    $(PAGE_IMAGES).each((_i, el) => {
        const src = ($(el).attr("src") || $(el).attr("data-src") || "").trim();
        // Algunas subidas llevan espacios en el nombre ("01 copy.webp")
        if (src.startsWith("https://")) pages.push(encodeUrl(src));
    });
    return pages;
}
