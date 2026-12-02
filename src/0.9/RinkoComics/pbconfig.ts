import { ContentRating, ExtensionInfo, SourceIntents } from "@paperback/types";

export default {
    name: "Rinko Comics",
    description: "Manhwas en inglés de Rinko Comics (rinkocomics.com)",
    version: "1.0.0",
    icon: "icon.png",
    language: "en",
    contentRating: ContentRating.MATURE,
    capabilities: [
        SourceIntents.DISCOVER_SECTION_PROVIDING,
        SourceIntents.SEARCH_RESULT_PROVIDING,
        SourceIntents.CHAPTER_PROVIDING,
        SourceIntents.CLOUDFLARE_BYPASS_PROVIDING,
    ],
    badges: [{ label: "English", textColor: "#ffffff", backgroundColor: "#e8622c" }],
    developers: [{ name: "Felii", github: "https://github.com/feliivk" }],
} satisfies ExtensionInfo;
