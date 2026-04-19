#!/usr/bin/env node

const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
const z = require("zod");
const {
  searchManga,
  getMangaDetails,
  getMangaFeed,
  getChapterAccessInfo,
  exportChapterCbz,
  exportChapterPdf,
} = require("./mangadex.js");

const mangaResultSchema = z.object({
  id: z.string().uuid(),
  title: z.string(),
  description: z.string(),
  status: z.string().nullable().optional(),
  year: z.number().nullable().optional(),
  author: z.string(),
  tags: z.array(z.string()),
  url: z.string(),
  thumbnail: z.string().nullable(),
});

const externalLinkSchema = z.object({
  name: z.string(),
  url: z.string(),
});

const chapterListItemSchema = z.object({
  id: z.string().uuid(),
  volume: z.string().nullable(),
  chapter: z.string().nullable(),
  title: z.string().nullable(),
  language: z.string(),
  group: z.string(),
  url: z.string(),
  externalUrl: z.string().nullable(),
  publishAt: z.string(),
});

const chapterAccessInfoOutputSchema = {
  chapterId: z.string().uuid(),
  chapter: z.string().nullable(),
  title: z.string().nullable(),
  chapterUrl: z.string(),
  language: z.string(),
  pageCount: z.number().int().nonnegative(),
  isUnavailable: z.boolean(),
  isExternal: z.boolean(),
  externalUrl: z.string().nullable(),
  mangaTitle: z.string(),
  readerUrl: z.string(),
  pdfDownloadUrl: z.null(),
  cbzDownloadUrl: z.null(),
  archiveDownloadUrl: z.null(),
  availableFormats: z.array(z.string()),
  message: z.string(),
};

const exportOutputSchema = {
  exportStatus: z.literal("success"),
  chapterId: z.string().uuid(),
  mangaTitle: z.string(),
  chapter: z.string().nullable(),
  title: z.string().nullable(),
  quality: z.enum(["original", "data-saver"]),
  outputPath: z.string(),
  fileName: z.string(),
  format: z.enum(["cbz", "pdf"]),
  pageCount: z.number().int().positive(),
};

function asTextResult(value, structuredContent, options = {}) {
  const { text, additionalContent = [] } = options;
  return {
    content: [
      {
        type: "text",
        text: text || (typeof value === "string" ? value : JSON.stringify(value, null, 2)),
      },
      ...additionalContent,
    ],
    structuredContent,
  };
}

function asErrorResult(message, error) {
  return {
    content: [{ type: "text", text: `${message}: ${error.message}` }],
    isError: true,
  };
}

function registerJsonTool(server, { name, description, inputSchema, outputSchema, run, errorMessage }) {
  server.registerTool(
    name,
    {
      description,
      inputSchema,
      outputSchema,
    },
    async (args) => {
      try {
        const result = await run(args);
        return asTextResult(result.value, result.structuredContent, result.presentation);
      } catch (error) {
        return asErrorResult(errorMessage, error);
      }
    }
  );
}

function getResourcePresentation(exportResult) {
  const absolutePath = path.resolve(exportResult.outputPath);
  const fileUri = pathToFileURL(absolutePath).href;
  const formatLabel = exportResult.format.toUpperCase();
  const mimeType = exportResult.format === "pdf"
    ? "application/pdf"
    : "application/vnd.comicbook+zip";

  return {
    text: [
      "export_status: success",
      `format: ${exportResult.format}`,
      `path: ${absolutePath}`,
    ].join("\n"),
    additionalContent: [
      {
        type: "resource_link",
        uri: fileUri,
        name: exportResult.fileName,
        mimeType,
        description: `${formatLabel} export for ${exportResult.mangaTitle || "chapter"}${exportResult.chapter ? ` chapter ${exportResult.chapter}` : ""}.`,
      },
    ],
  };
}

async function main() {
  const server = new McpServer({
    name: "mangadex-mcp",
    version: "1.0.0",
  });

  registerJsonTool(server, {
    name: "search_manga",
    description: "Search MangaDex by title and return MangaDex search metadata only.",
    inputSchema: {
      query: z.string().min(1).describe("The manga title to search for."),
    },
    outputSchema: {
      query: z.string(),
      totalResults: z.number().int().nonnegative(),
      results: z.array(mangaResultSchema),
    },
    errorMessage: "Error searching manga",
    run: async ({ query }) => {
      const results = await searchManga(query);
      return {
        value: results,
        structuredContent: {
          query,
          totalResults: results.length,
          results,
        },
      };
    },
  });

  registerJsonTool(server, {
    name: "get_manga_details",
    description: "Return MangaDex metadata and mapped external links for a manga. Prefer reporting only this metadata, not general background knowledge.",
    inputSchema: {
      mangaId: z.string().uuid().describe("The MangaDex UUID for the manga."),
    },
    outputSchema: {
      id: z.string().uuid(),
      title: z.string(),
      description: z.string(),
      status: z.string().nullable().optional(),
      year: z.number().nullable().optional(),
      tags: z.array(z.string()),
      externalLinks: z.array(externalLinkSchema),
      image: z.string().nullable(),
    },
    errorMessage: "Error fetching manga details",
    run: async ({ mangaId }) => {
      const details = await getMangaDetails(mangaId);
      return {
        value: details,
        structuredContent: details,
      };
    },
  });

  registerJsonTool(server, {
    name: "get_manga_chapters",
    description: "List recent English chapter metadata for a manga.",
    inputSchema: {
      mangaId: z.string().uuid().describe("The MangaDex UUID for the manga."),
      limit: z.number().int().min(1).max(100).optional().default(50),
      offset: z.number().int().min(0).optional().default(0),
    },
    outputSchema: {
      mangaId: z.string().uuid(),
      totalResults: z.number().int().nonnegative(),
      results: z.array(chapterListItemSchema),
    },
    errorMessage: "Error fetching manga feed",
    run: async ({ mangaId, limit, offset }) => {
      const chapters = await getMangaFeed(mangaId, offset, limit);
      return {
        value: chapters,
        structuredContent: {
          mangaId,
          totalResults: chapters.length,
          results: chapters,
        },
      };
    },
  });

  registerJsonTool(server, {
    name: "get_chapter_access_info",
    description: "Return chapter access metadata only, including the MangaDex reader URL or external host URL. MangaDex does not provide PDF/CBZ download URLs here.",
    inputSchema: {
      chapterId: z.string().uuid().describe("The MangaDex UUID for the chapter."),
    },
    outputSchema: chapterAccessInfoOutputSchema,
    errorMessage: "Error fetching chapter access info",
    run: async ({ chapterId }) => {
      const accessInfo = await getChapterAccessInfo(chapterId);
      return {
        value: accessInfo,
        structuredContent: accessInfo,
      };
    },
  });

  registerJsonTool(server, {
    name: "export_chapter_cbz",
    description: "Export an internal MangaDex chapter to a local CBZ file. External-hosted chapters cannot be exported through MangaDex. After calling, prefer reporting only the saved path unless the user asked for more detail.",
    inputSchema: {
      chapterId: z.string().uuid().describe("The MangaDex UUID for the chapter."),
      quality: z.enum(["original", "data-saver"]).optional().default("original").describe("Whether to export original images or MangaDex data-saver images."),
      outputDir: z.string().optional().describe("Optional output directory, relative to the current project directory unless absolute."),
    },
    outputSchema: exportOutputSchema,
    errorMessage: "Error exporting chapter CBZ",
    run: async ({ chapterId, quality, outputDir }) => {
      const exportResult = await exportChapterCbz(chapterId, { quality, outputDir });
      return {
        value: exportResult,
        structuredContent: exportResult,
        presentation: getResourcePresentation(exportResult),
      };
    },
  });

  registerJsonTool(server, {
    name: "export_chapter_pdf",
    description: "Export an internal MangaDex chapter to a local PDF file. External-hosted chapters cannot be exported through MangaDex. After calling, prefer reporting only the saved path unless the user asked for more detail.",
    inputSchema: {
      chapterId: z.string().uuid().describe("The MangaDex UUID for the chapter."),
      quality: z.enum(["original", "data-saver"]).optional().default("original").describe("Whether to export original images or MangaDex data-saver images."),
      outputDir: z.string().optional().describe("Optional output directory, relative to the current project directory unless absolute."),
    },
    outputSchema: exportOutputSchema,
    errorMessage: "Error exporting chapter PDF",
    run: async ({ chapterId, quality, outputDir }) => {
      const exportResult = await exportChapterPdf(chapterId, { quality, outputDir });
      return {
        value: exportResult,
        structuredContent: exportResult,
        presentation: getResourcePresentation(exportResult),
      };
    },
  });

  registerJsonTool(server, {
    name: "get_manga_external_links",
    description: "Return only external links for a manga, including MangaDex itself and any mapped sites in MangaDex metadata.",
    inputSchema: {
      mangaId: z.string().uuid().describe("The MangaDex UUID for the manga."),
    },
    outputSchema: {
      mangaId: z.string().uuid(),
      title: z.string(),
      links: z.array(externalLinkSchema),
    },
    errorMessage: "Error fetching external links",
    run: async ({ mangaId }) => {
      const details = await getMangaDetails(mangaId);
      return {
        value: details.externalLinks,
        structuredContent: {
          mangaId,
          title: details.title,
          links: details.externalLinks,
        },
      };
    },
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("mangadex-mcp server running on stdio");
}

main().catch((error) => {
  console.error("mangadex-mcp server error:", error);
  process.exit(1);
});
