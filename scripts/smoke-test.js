const path = require("node:path");
const fs = require("node:fs/promises");
const { pathToFileURL } = require("node:url");
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { StdioClientTransport } = require("@modelcontextprotocol/sdk/client/stdio.js");

function getStructuredToolResult(toolResult) {
  return toolResult.structuredContent || JSON.parse(toolResult.content[0].text);
}

async function main() {
  const client = new Client({
    name: "mangadex-mcp-smoke-test",
    version: "1.0.0",
  });

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.resolve(__dirname, "..", "src", "index.js")],
    cwd: path.resolve(__dirname, ".."),
    stderr: "pipe",
  });

  if (transport.stderr) {
    transport.stderr.on("data", (chunk) => {
      process.stderr.write(chunk);
    });
  }

  await client.connect(transport);

  console.log("Listing tools...");
  const tools = await client.listTools();
  console.log(`Tools: ${tools.tools.map((tool) => tool.name).sort().join(", ")}`);

  console.log("\nSearching for 'One Piece'...");
  const search = await client.callTool({
    name: "search_manga",
    arguments: {
      query: "One Piece",
    },
  });

  const searchResults = JSON.parse(search.content[0].text);
  console.log(`Found ${searchResults.length} results.`);
  if (searchResults.length > 0) {
    const firstManga = searchResults[0];
    console.log(`First Result: ${firstManga.title} (${firstManga.id})`);

    console.log("\nFetching details and external links...");
    const details = await client.callTool({
      name: "get_manga_details",
      arguments: {
        mangaId: firstManga.id,
      },
    });
    console.log("Details fetched successfully.");

    console.log("\nFetching recent chapters...");
    const chapters = await client.callTool({
      name: "get_manga_chapters",
      arguments: {
        mangaId: firstManga.id,
        limit: 5,
      },
    });
    const chaptersList = JSON.parse(chapters.content[0].text);
    console.log(`Fetched ${chaptersList.length} chapters.`);

    if (chaptersList.length > 0) {
      const firstChapter = chaptersList[0];
      console.log(`First Chapter: ${firstChapter.chapter} - ${firstChapter.title} (${firstChapter.id})`);

      console.log("\nFetching chapter download links (MangaDex@Home)...");
      const downloadLinks = await client.callTool({
        name: "get_chapter_access_info",
        arguments: {
          chapterId: firstChapter.id,
        },
      });
      const links = JSON.parse(downloadLinks.content[0].text);
      if (links.isExternal) {
        console.log(`Chapter is external: ${links.externalUrl}`);
      } else {
        console.log(`Internal reader URL: ${links.readerUrl}`);
      }
    }
  }

  console.log("\nSearching for 'Berserk' to validate internal MangaDex@Home page links...");
  const berserkSearch = await client.callTool({
    name: "search_manga",
    arguments: {
      query: "Berserk",
    },
  });

  const berserkResults = JSON.parse(berserkSearch.content[0].text);
  if (berserkResults.length === 0) {
    throw new Error("Expected at least one Berserk search result.");
  }

  const berserk = berserkResults[0];
  const berserkChapters = await client.callTool({
    name: "get_manga_chapters",
    arguments: {
      mangaId: berserk.id,
      limit: 10,
    },
  });

  const berserkChapterList = JSON.parse(berserkChapters.content[0].text);
  const internalChapter = berserkChapterList.find((chapter) => !chapter.externalUrl);

  if (!internalChapter) {
    throw new Error("Expected at least one internal Berserk chapter.");
  }

  const berserkLinksResponse = await client.callTool({
    name: "get_chapter_access_info",
    arguments: {
      chapterId: internalChapter.id,
    },
  });

  const berserkLinks = getStructuredToolResult(berserkLinksResponse);
  if (berserkLinks.isExternal) {
    throw new Error("Expected an internal Berserk chapter.");
  }

  if (
    berserkLinks.readerUrl !== berserkLinks.chapterUrl ||
    berserkLinks.pdfDownloadUrl !== null ||
    berserkLinks.cbzDownloadUrl !== null ||
    !Array.isArray(berserkLinks.availableFormats) ||
    !berserkLinks.availableFormats.includes("web-reader")
  ) {
    throw new Error("Internal chapter response did not return the expected chapter-level access info.");
  }

  console.log(
    `Validated internal chapter access info with reader URL ${berserkLinks.readerUrl} and no PDF/CBZ download URL.`
  );

  console.log("\nExporting the internal chapter to CBZ...");
  const exportOutputDir = path.join("tmp", "smoke-cbz");
  const exportResponse = await client.callTool({
    name: "export_chapter_cbz",
    arguments: {
      chapterId: internalChapter.id,
      quality: "data-saver",
      outputDir: exportOutputDir,
    },
  });

  if (exportResponse.isError) {
    throw new Error(exportResponse.content[0].text);
  }

  const exportResult = getStructuredToolResult(exportResponse);
  const cbzResourceLink = exportResponse.content.find((item) => item.type === "resource_link");
  const exportedStat = await fs.stat(exportResult.outputPath);
  if (
    exportResult.format !== "cbz" ||
    !exportResult.outputPath.endsWith(".cbz") ||
    exportedStat.size === 0 ||
    !cbzResourceLink ||
    cbzResourceLink.uri !== pathToFileURL(path.resolve(exportResult.outputPath)).href
  ) {
    throw new Error("CBZ export did not produce a non-empty .cbz file with a resource link.");
  }

  console.log(`Exported CBZ: ${exportResult.outputPath}`);
  await fs.rm(path.resolve(process.cwd(), exportOutputDir), { recursive: true, force: true });

  console.log("\nExporting the internal chapter to PDF...");
  const pdfOutputDir = path.join("tmp", "smoke-pdf");
  const pdfResponse = await client.callTool({
    name: "export_chapter_pdf",
    arguments: {
      chapterId: internalChapter.id,
      quality: "data-saver",
      outputDir: pdfOutputDir,
    },
  });

  if (pdfResponse.isError) {
    throw new Error(pdfResponse.content[0].text);
  }

  const pdfResult = getStructuredToolResult(pdfResponse);
  const pdfResourceLink = pdfResponse.content.find((item) => item.type === "resource_link");
  const pdfStat = await fs.stat(pdfResult.outputPath);
  if (
    pdfResult.format !== "pdf" ||
    !pdfResult.outputPath.endsWith(".pdf") ||
    pdfStat.size === 0 ||
    !pdfResourceLink ||
    pdfResourceLink.uri !== pathToFileURL(path.resolve(pdfResult.outputPath)).href
  ) {
    throw new Error("PDF export did not produce a non-empty .pdf file with a resource link.");
  }

  console.log(`Exported PDF: ${pdfResult.outputPath}`);
  await fs.rm(path.resolve(process.cwd(), pdfOutputDir), { recursive: true, force: true });

  await transport.close();
  console.log("\nSmoke test passed!");
}

main().catch((error) => {
  console.error("\nSmoke test failed:", error);
  process.exit(1);
});
