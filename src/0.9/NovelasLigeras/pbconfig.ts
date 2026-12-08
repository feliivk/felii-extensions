import { ContentRating, ExtensionInfo, SourceIntents } from "@paperback/types";

export default {
    name: "NOVA Novelas Ligeras",
    description: "Novelas ligeras y web en español de NOVA (novelasligeras.net)",
    version: "1.1.0",
    icon: "icon.png",
    language: "es",
    contentRating: ContentRating.MATURE,
    capabilities: [
        SourceIntents.DISCOVER_SECTION_PROVIDING,
        SourceIntents.SEARCH_RESULT_PROVIDING,
        SourceIntents.CHAPTER_PROVIDING,
        SourceIntents.SETTINGS_FORM_PROVIDING,
        SourceIntents.CLOUDFLARE_BYPASS_PROVIDING,
    ],
    badges: [
        { label: "Novelas", textColor: "#ffffff", backgroundColor: "#7c3aed" },
        { label: "Español", textColor: "#ffffff", backgroundColor: "#2563eb" },
        { label: "Cloudflare", textColor: "#ffffff", backgroundColor: "#f97316" },
    ],
    developers: [{ name: "Felii", github: "https://github.com/feliivk" }],
} satisfies ExtensionInfo;
