// XHTML de los capítulos de las fuentes de novelas.
//
// El lector de Paperback parsea el capítulo como XML estricto y lo renderiza: un
// carácter o una etiqueta mal formada deja el capítulo en blanco, y cualquier
// marcado del sitio que se cuele (manejadores on*, estilos, <object>…) le llega tal cual.
//
// Como net.ts, este directorio no genera bundle propio: se empaqueta dentro de
// cada fuente que lo importa.

/** Escapa un texto para insertarlo como contenido de un elemento. */
export function escapeXml(text: string): string {
    return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// Fuera del rango Char de XML 1.0: controles C0, sustitutos sueltos, U+FFFE y U+FFFF.
const NON_XML_CHARS = /[^\t\n\r -\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu;

/**
 * Adapta a XML el HTML que serializa cheerio: quita los caracteres que XML no admite
 * y los comentarios, deja sólo las cinco entidades predefinidas y autocierra las
 * etiquetas vacías. La raíz única la pone quien llama.
 */
export function toXmlSafe(html: string): string {
    const text = html.replace(NON_XML_CHARS, "");
    // Pasado el último "-->" ningún comentario puede cerrarse: buscar ahí no quita
    // nada y recorre el resto del texto una vez por cada "<!--" suelto.
    const commentsEnd = text.lastIndexOf("-->") + 3;
    return (text.slice(0, commentsEnd).replace(/<!--[\s\S]*?-->/g, "") + text.slice(commentsEnd))
        .replace(/&nbsp;/g, "&#160;")
        .replace(/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/g, "&amp;")
        .replace(/<(br|hr)\s*\/?>/gi, "<$1/>")
        // Atributos entre comillas: un ">" dentro de alt no cierra la etiqueta. Una comilla
        // sin pareja cuenta como un carácter más y el final del texto también termina la
        // búsqueda: así nunca fracasa, y no se repite desde cada "<img" que no se cierra.
        .replace(/<img\b((?:[^>"']|"[^"]*"|'[^']*'|["'])*?)(\/?>|$)/gi, (tag, attributes: string, close: string) =>
            close ? `<img${attributes}/>` : tag,
        );
}

// Espacios y los caracteres más habituales que no dibujan nada: controles, guion blando,
// de anchura cero, de dirección, operadores invisibles, selectores de variación, el
// plano 14 (etiquetas y más selectores) y los rellenos en blanco de Hangul y braille.
const INVISIBLE =
    /&#160;|[\uDB40-\uDB43][\uDC00-\uDFFF]|[\s\u007F-\u009F\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180F\u200B-\u200F\u202A-\u202E\u2060-\u206F\u2800\u3164\uFE00-\uFE0F\uFFA0\uFFF0-\uFFFB]/g;

/**
 * ¿Queda algo que leer en un capítulo que ya pasó por enforceReaderMarkup? Cuentan el
 * texto y las imágenes; no los espacios, los caracteres invisibles ni las etiquetas vacías.
 */
export function hasReadableContent(xhtml: string): boolean {
    return xhtml.replace(/<img\b[^<>]*>/gi, "x").replace(/<[^<>]+>/g, "").replace(INVISIBLE, "") !== "";
}

/** URL que el lector puede cargar como imagen: https, con un host que no empieza por un separador, y sin espacios, <, > ni comillas. */
export function isReaderImageUrl(url: string): boolean {
    return /^https:\/\/[^\s<>"'/?#\\:@.][^\s<>"']*$/.test(url);
}

const ROOT_OPEN = '<div xmlns="http://www.w3.org/1999/xhtml">';

// Lo único que el saneado de capítulos emite a propósito: estas etiquetas sin
// atributos, <img> con src https y alt, y el <div> raíz con el xmlns de XHTML.
const READER_TAGS = new Set([
    "p", "br", "b", "strong", "i", "em", "u", "s", "blockquote", "hr",
    "h1", "h2", "h3", "h4", "h5", "h6", "ul", "ol", "li", "img", "figure",
]);

// Vacías en HTML: se serializan sin etiqueta de cierre, así que no abren un
// subárbol que haya que descartar.
const HTML_VOID_TAGS = new Set([
    "area", "base", "basefont", "bgsound", "br", "col", "embed", "frame", "hr", "img",
    "input", "keygen", "link", "meta", "param", "source", "track", "wbr",
]);

// Inicio de una etiqueta de apertura o de cierre: "<p", "</p", "<img".
const TAG_START = /<(\/?)([A-Za-z][^\s/>]*)/y;

function isXmlChar(code: number): boolean {
    return (
        code === 0x9 || code === 0xa || code === 0xd ||
        (code >= 0x20 && code <= 0xd7ff) ||
        (code >= 0xe000 && code <= 0xfffd) ||
        (code >= 0x10000 && code <= 0x10ffff)
    );
}

// Un "&" sólo se conserva si abre una entidad predefinida o una referencia
// numérica a un carácter válido; cualquier otro rompería el parseo.
function fixAmpersands(text: string): string {
    if (!text.includes("&")) return text;
    return text.replace(
        /&(?:(amp|lt|gt|quot|apos)|#(\d+)|#x([0-9a-fA-F]+));|&/g,
        (match, named?: string, decimal?: string, hex?: string) => {
            if (named) return match;
            if (decimal) return isXmlChar(parseInt(decimal, 10)) ? match : `&amp;${match.slice(1)}`;
            if (hex) return isXmlChar(parseInt(hex, 16)) ? match : `&amp;${match.slice(1)}`;
            return "&amp;";
        },
    );
}

const PREDEFINED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

// Valor real de un texto ya pasado por fixAmpersands (todas sus referencias son válidas).
function decodeReferences(text: string): string {
    return text.replace(
        /&(?:(amp|lt|gt|quot|apos)|#(\d+)|#x([0-9a-fA-F]+));/g,
        (_match, named?: string, decimal?: string, hex?: string) =>
            named ? (PREDEFINED[named] ?? "") : String.fromCodePoint(decimal ? parseInt(decimal, 10) : parseInt(hex ?? "", 16)),
    );
}

function xmlText(text: string): string {
    return fixAmpersands(text).replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// Posición del ">" que cierra la etiqueta abierta en `start`, sin contar los que
// van dentro de un valor entre comillas; -1 si la etiqueta no llega a cerrarse.
function tagEnd(xml: string, start: number): number {
    let quote = 0;
    for (let i = start + 1; i < xml.length; i++) {
        const code = xml.charCodeAt(i);
        if (quote !== 0) {
            if (code === quote) quote = 0;
        } else if (code === 0x22 || code === 0x27) {
            quote = code;
        } else if (code === 0x3e) {
            return i;
        }
    }
    return -1;
}

function imageTag(attributes: string): string {
    let src: string | undefined;
    let alt: string | undefined;
    // El valor es opcional para consumir de una vez un nombre que no lo lleva: si se
    // exigiera, la búsqueda se repetiría desde cada carácter de un nombre largo.
    const attribute = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'))?/g;
    let match: RegExpExecArray | null;
    while ((match = attribute.exec(attributes)) !== null) {
        const name = (match[1] ?? "").toLowerCase();
        const value = match[2] ?? match[3];
        if (value === undefined) continue;
        // Como en HTML, de un atributo repetido vale el primero.
        if (name === "src" && src === undefined) src = value;
        else if (name === "alt" && alt === undefined) alt = value;
    }
    // La URL se valida ya decodificada: `&#34;` o `&#10;` no cuelan una comilla o un salto.
    const cleanSrc = fixAmpersands(src ?? "");
    if (!isReaderImageUrl(decodeReferences(cleanSrc))) return "";
    const cleanAlt = fixAmpersands((alt ?? "").replace(/[<>"]/g, ""));
    return `<img src="${cleanSrc}"${cleanAlt ? ` alt="${cleanAlt}"` : ""}/>`;
}

/**
 * Última barrera antes de entregar el capítulo al lector. No confía en el árbol que
 * acaba de sanear cada fuente: recorre el texto ya serializado y lo vuelve a escribir
 * dejando pasar sólo las etiquetas de READER_TAGS (sin atributos), <img> con src
 * https y alt, y el <div> raíz. Cualquier otro elemento se descarta con su
 * contenido, y todo "<" que no abra una de esas etiquetas sale escapado como texto.
 *
 * Así lo que se devuelve nunca contiene marcado que no haya escrito esta función,
 * y además queda bien formado: cierra lo que quede abierto e ignora los cierres sueltos.
 * Con la salida normal del saneado no cambia ni un byte.
 */
export function enforceReaderMarkup(xhtml: string): string {
    const xml = xhtml.replace(NON_XML_CHARS, "");
    const out: string[] = [ROOT_OPEN];
    const open: string[] = [];
    // Cuántas veces está abierta cada etiqueta: un cierre suelto se ignora sin recorrer `open`.
    const openCount = new Map<string, number>();
    const unclosed = new Set<string>();
    let rootPending = true;
    let dropped = "";
    let droppedDepth = 0;
    let pos = 0;

    while (pos < xml.length) {
        const lt = xml.indexOf("<", pos);
        const text = xml.slice(pos, lt < 0 ? xml.length : lt);
        if (text && !dropped) {
            if (text.trim()) rootPending = false;
            out.push(xmlText(text));
        }
        if (lt < 0) break;

        // Comentarios, CDATA, instrucciones de proceso y declaraciones: fuera.
        const next = xml.charAt(lt + 1);
        if (next === "!" || next === "?") {
            let closer = ">";
            if (xml.startsWith("<!--", lt)) closer = "-->";
            else if (xml.startsWith("<![CDATA[", lt)) closer = "]]>";
            else if (next === "?") closer = "?>";
            // Si un cierre no aparece ya no aparecerá más adelante: no se vuelve a buscar.
            const end = unclosed.has(closer) ? -1 : xml.indexOf(closer, lt + 2);
            if (end >= 0) {
                pos = end + closer.length;
                continue;
            }
            unclosed.add(closer);
        }

        TAG_START.lastIndex = lt;
        const tag = TAG_START.exec(xml);
        const end = tag ? tagEnd(xml, lt) : -1;
        if (!tag || end < 0) {
            // No es una etiqueta (o no se cierra): el resto se trata como texto.
            if (!dropped) out.push(tag ? xmlText(xml.slice(lt)) : "&lt;");
            if (tag) break;
            pos = lt + 1;
            continue;
        }

        const closing = tag[1] === "/";
        const name = (tag[2] ?? "").toLowerCase();
        const attributes = xml.slice(lt + tag[0].length, end);
        const selfClosing = /\/\s*$/.test(attributes);
        pos = end + 1;

        if (dropped) {
            if (name !== dropped) continue;
            if (closing) droppedDepth--;
            else if (!selfClosing) droppedDepth++;
            if (droppedDepth === 0) dropped = "";
            continue;
        }

        if (closing) {
            if (!openCount.get(name)) continue;
            const index = open.lastIndexOf(name);
            while (open.length > index) {
                const top = open.pop() ?? "";
                openCount.set(top, (openCount.get(top) ?? 1) - 1);
                out.push(`</${top}>`);
            }
            continue;
        }

        // La raíz ya está escrita; un <div> en cualquier otro sitio no es nuestro.
        if (rootPending && name === "div") {
            rootPending = false;
            continue;
        }
        rootPending = false;

        if (!READER_TAGS.has(name)) {
            if (!selfClosing && !HTML_VOID_TAGS.has(name)) {
                dropped = name;
                droppedDepth = 1;
            }
            continue;
        }
        if (name === "img") {
            out.push(imageTag(attributes));
        } else if (HTML_VOID_TAGS.has(name)) {
            out.push(`<${name}/>`);
        } else if (selfClosing) {
            out.push(`<${name}></${name}>`);
        } else {
            out.push(`<${name}>`);
            open.push(name);
            openCount.set(name, (openCount.get(name) ?? 0) + 1);
        }
    }

    while (open.length > 0) out.push(`</${open.pop()}>`);
    out.push("</div>");
    return out.join("");
}
