// HiveToons, VortexScans y NyxScans usan la misma plataforma: en algunas secciones del home
// (Popular Today y similares) manda los géneros sin nombre, y con eso no se sabe si una serie
// es +18. Aquí se averigua con la API de cada sitio.

const KNOWN_TTL = 10 * 60_000;

type Flagged = { mangaId: string; isAdult: boolean };
type Tile = { mangaId: string; title: string; isAdult: boolean | undefined };

export class AdultLookup {
    // undefined: se buscó y la API no la devuelve.
    private known = new Map<string, boolean | undefined>();
    private expiry = 0;
    private queue: Promise<void> = Promise.resolve();

    /** `query` pide /api/query con esos parámetros y lanza un error si la respuesta no trae posts. */
    constructor(private readonly query: (params: string) => Promise<Flagged[]>) {}

    /** Completa `isAdult` en las tarjetas que no lo traen. Las que no se pueden averiguar siguen en undefined. */
    fill(tiles: Tile[]): Promise<void> {
        const pending = tiles.filter((t) => t.isAdult === undefined);
        if (pending.length === 0) return Promise.resolve();
        // De una en una: la app pide varias secciones a la vez y casi todas repiten series.
        this.queue = this.queue.then(() => this.resolve(pending));
        return this.queue;
    }

    private async resolve(tiles: Tile[]): Promise<void> {
        try {
            if (Date.now() >= this.expiry) {
                const top = await this.query("perPage=100&page=1&orderBy=totalViews&orderDirection=desc");
                this.known = new Map(top.map((p) => [p.mangaId, p.isAdult]));
                this.expiry = Date.now() + KNOWN_TTL;
            }
            for (const { mangaId, title } of tiles) {
                if (this.known.has(mangaId)) continue;
                const found = await this.query(`searchTerm=${encodeURIComponent(title)}&perPage=5`);
                this.known.set(mangaId, found.find((p) => p.mangaId === mangaId)?.isAdult);
            }
        } catch {
            // Si la API falla no se insiste con el resto: vale lo que ya se sepa.
        }
        for (const tile of tiles) tile.isAdult = this.known.get(tile.mangaId);
    }
}
