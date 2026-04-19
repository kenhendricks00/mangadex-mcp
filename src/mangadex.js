const axios = require("axios");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const { pipeline } = require("node:stream/promises");
const { PDFDocument } = require("pdf-lib");
const yazl = require("yazl");

const BASE_URL = "https://api.mangadex.org";
const http = axios.create({
  baseURL: BASE_URL,
  timeout: 15000,
  headers: {
    "User-Agent": "MangaDex-MCP/1.0.0 (https://github.com/KennethHendricks/mangadex-mcp)",
  },
});

const LINK_MAP = {
  al: "AniList",
  ap: "Anime-Planet",
  bw: "BookWalker",
  kt: "Kitsu",
  mu: "MangaUpdates",
  nu: "NovelUpdates",
  mal: "MyAnimeList",
  cdj: "CDJapan",
  ebj: "eBookJapan",
  amz: "Amazon",
  engtl: "Official English",
  raw: "Raw",
};

const DEFAULT_EXPORT_DIR = path.resolve(process.cwd(), "exports", "chapters");
const CONTENT_RATINGS = ["safe", "suggestive", "erotica"];
const ENGLISH_LANGUAGE = "en";

function getPreferredLocalizedValue(values, fallback = "") {
  if (!values || typeof values !== "object") {
    return fallback;
  }

  return values.en || Object.values(values)[0] || fallback;
}

function sanitizePathSegment(value, fallback = "untitled") {
  const sanitized = String(value || "")
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\.+$/g, "");

  return sanitized || fallback;
}

function getChapterBaseName({ mangaTitle, chapter, title, chapterId }) {
  const parts = [];

  if (mangaTitle) {
    parts.push(sanitizePathSegment(mangaTitle));
  }

  if (chapter) {
    parts.push(`Chapter ${sanitizePathSegment(chapter)}`);
  } else {
    parts.push(`Chapter ${chapterId.slice(0, 8)}`);
  }

  if (title) {
    parts.push(sanitizePathSegment(title));
  }

  return parts.join(" - ");
}

function getPageExtension(fileName) {
  const extension = path.extname(fileName || "").toLowerCase();
  return extension || ".jpg";
}

function getPdfImageFormat(fileName) {
  const extension = getPageExtension(fileName);
  if (extension === ".jpg" || extension === ".jpeg") {
    return "jpg";
  }

  if (extension === ".png") {
    return "png";
  }

  return null;
}

function buildChapterAccessInfo(chapterContext, overrides = {}) {
  return {
    ...chapterContext,
    readerUrl: chapterContext.externalUrl || chapterContext.chapterUrl,
    pdfDownloadUrl: null,
    cbzDownloadUrl: null,
    archiveDownloadUrl: null,
    ...overrides,
  };
}

function resolveExternalLink(key, value) {
  const urlBuilders = {
    mal: (id) => `https://myanimelist.net/manga/${id}`,
    al: (id) => `https://anilist.co/manga/${id}`,
    ap: (id) => `https://www.anime-planet.com/manga/${id}`,
    kt: (id) => `https://kitsu.io/manga/${id}`,
    mu: (id) => `https://www.mangaupdates.com/series.html?id=${id}`,
    nu: (slug) => `https://www.novelupdates.com/series/${slug}`,
    bw: (id) => `https://bookwalker.jp/${id}`,
  };

  return {
    name: LINK_MAP[key] || key,
    url: urlBuilders[key] ? urlBuilders[key](value) : value,
  };
}

async function fetchChapterRecord(chapterId) {
  const response = await http.get(`/chapter/${chapterId}`, {
    params: {
      "includes[]": ["manga"],
    },
  });

  return response.data.data;
}

function getChapterContext(chapter) {
  const chapterAttr = chapter.attributes;
  const manga = chapter.relationships.find((relationship) => relationship.type === "manga");
  const mangaTitle = manga ? getPreferredLocalizedValue(manga.attributes?.title) : "";

  return {
    chapterId: chapter.id,
    chapter: chapterAttr.chapter,
    title: chapterAttr.title,
    chapterUrl: `https://mangadex.org/chapter/${chapter.id}`,
    language: chapterAttr.translatedLanguage,
    pageCount: chapterAttr.pages || 0,
    isUnavailable: Boolean(chapterAttr.isUnavailable),
    isExternal: Boolean(chapterAttr.externalUrl),
    externalUrl: chapterAttr.externalUrl || null,
    mangaTitle,
  };
}

async function getAtHomeChapterPages(chapterId, quality = "original") {
  const serverResponse = await http.get(`/at-home/server/${chapterId}`);
  const { baseUrl } = serverResponse.data;
  const { hash, data = [], dataSaver = [] } = serverResponse.data.chapter;
  const fileNames = quality === "data-saver" ? dataSaver : data;
  const qualityPath = quality === "data-saver" ? "data-saver" : "data";

  return {
    quality,
    pages: fileNames.map((fileName, index) => ({
      page: index + 1,
      fileName,
      url: `${baseUrl}/${qualityPath}/${hash}/${fileName}`,
    })),
  };
}

async function writeCbzArchive(outputPath, files) {
  await fsp.mkdir(path.dirname(outputPath), { recursive: true });

  const zipFile = new yazl.ZipFile();
  const outputStream = fs.createWriteStream(outputPath);
  const closePromise = new Promise((resolve, reject) => {
    outputStream.on("close", resolve);
    outputStream.on("error", reject);
    zipFile.outputStream.on("error", reject);
  });

  zipFile.outputStream.pipe(outputStream);

  for (const file of files) {
    zipFile.addFile(file.sourcePath, file.archivePath);
  }

  zipFile.end();
  await closePromise;
}

async function writePdfDocument(outputPath, files) {
  await fsp.mkdir(path.dirname(outputPath), { recursive: true });

  const pdfDoc = await PDFDocument.create();

  for (const file of files) {
    const pdfImageFormat = getPdfImageFormat(file.archivePath);
    if (!pdfImageFormat) {
      throw new Error(`Unsupported image format for PDF export: ${path.extname(file.archivePath) || "unknown"}.`);
    }

    const imageBytes = await fsp.readFile(file.sourcePath);
    const image =
      pdfImageFormat === "png"
        ? await pdfDoc.embedPng(imageBytes)
        : await pdfDoc.embedJpg(imageBytes);
    const page = pdfDoc.addPage([image.width, image.height]);

    page.drawImage(image, {
      x: 0,
      y: 0,
      width: image.width,
      height: image.height,
    });
  }

  const pdfBytes = await pdfDoc.save();
  await fsp.writeFile(outputPath, pdfBytes);
}

/**
 * Search for manga by title.
 */
async function searchManga(query) {
  const response = await http.get("/manga", {
    params: {
      title: query,
      limit: 10,
      "includes[]": ["cover_art", "author", "artist"],
      "contentRating[]": CONTENT_RATINGS,
    },
  });

  return response.data.data.map((manga) => {
    const attr = manga.attributes;
    const coverArt = manga.relationships.find((r) => r.type === "cover_art");
    const author = manga.relationships.find((r) => r.type === "author");

    return {
      id: manga.id,
      title: getPreferredLocalizedValue(attr.title),
      description: getPreferredLocalizedValue(attr.description),
      status: attr.status,
      year: attr.year,
      author: author ? author.attributes?.name : "Unknown",
      tags: attr.tags.map((t) => t.attributes.name.en),
      url: `https://mangadex.org/title/${manga.id}`,
      thumbnail: coverArt ? `https://uploads.mangadex.org/covers/${manga.id}/${coverArt.attributes?.fileName}.256.jpg` : null,
    };
  });
}

/**
 * Get detailed information for a manga.
 */
async function getMangaDetails(id) {
  const response = await http.get(`/manga/${id}`, {
    params: {
      "includes[]": ["cover_art", "author", "artist", "tag"],
    },
  });

  const manga = response.data.data;
  const attr = manga.attributes;
  const coverArt = manga.relationships.find((r) => r.type === "cover_art");

  const externalLinks = [];
  if (attr.links) {
    for (const [key, value] of Object.entries(attr.links)) {
      externalLinks.push(resolveExternalLink(key, value));
    }
  }

  // Add MangaDex itself
  externalLinks.push({ name: "MangaDex", url: `https://mangadex.org/title/${id}` });

  return {
    id: manga.id,
    title: getPreferredLocalizedValue(attr.title),
    description: getPreferredLocalizedValue(attr.description),
    status: attr.status,
    year: attr.year,
    tags: attr.tags.map((t) => t.attributes.name.en),
    externalLinks,
    image: coverArt ? `https://uploads.mangadex.org/covers/${manga.id}/${coverArt.attributes?.fileName}` : null,
  };
}

/**
 * Get chapter feed for a manga.
 */
async function getMangaFeed(mangaId, offset = 0, limit = 100) {
  const response = await http.get(`/manga/${mangaId}/feed`, {
    params: {
      limit,
      offset,
      "translatedLanguage[]": [ENGLISH_LANGUAGE],
      "order[chapter]": "desc",
      "includes[]": ["scanlation_group"],
    },
  });

  return response.data.data.map((chapter) => {
    const attr = chapter.attributes;
    const group = chapter.relationships.find((r) => r.type === "scanlation_group");

    return {
      id: chapter.id,
      volume: attr.volume,
      chapter: attr.chapter,
      title: attr.title,
      language: attr.translatedLanguage,
      group: group ? group.attributes?.name : "Unknown",
      url: `https://mangadex.org/chapter/${chapter.id}`,
      externalUrl: attr.externalUrl,
      publishAt: attr.publishAt,
    };
  });
}

/**
 * Get chapter-level access info for a chapter.
 */
async function getChapterAccessInfo(chapterId) {
  const chapter = await fetchChapterRecord(chapterId);
  const chapterContext = getChapterContext(chapter);

  if (chapterContext.externalUrl) {
    return buildChapterAccessInfo(chapterContext, {
      availableFormats: ["external-reader"],
      message: "This chapter is hosted on an external site. MangaDex does not provide a PDF/CBZ download URL here; use readerUrl/externalUrl instead.",
    });
  }

  if (chapterContext.isUnavailable) {
    return buildChapterAccessInfo(chapterContext, {
      readerUrl: chapterContext.chapterUrl,
      availableFormats: [],
      message: "This chapter is marked unavailable by MangaDex and does not currently expose readable page URLs.",
    });
  }

  return buildChapterAccessInfo(chapterContext, {
    readerUrl: chapterContext.chapterUrl,
    availableFormats: ["web-reader"],
    message: "MangaDex does not expose a PDF/CBZ chapter download URL through this API. Use readerUrl to open the chapter in the MangaDex reader.",
  });
}

async function prepareChapterExport(chapterId, options = {}, fileExtension) {
  const { quality = "original", outputDir } = options;
  const formatLabel = fileExtension.toUpperCase();

  if (!["original", "data-saver"].includes(quality)) {
    throw new Error("quality must be either 'original' or 'data-saver'.");
  }

  const chapter = await fetchChapterRecord(chapterId);
  const chapterContext = getChapterContext(chapter);

  if (chapterContext.externalUrl) {
    throw new Error(`This chapter is hosted on an external site and cannot be exported to ${formatLabel} through MangaDex.`);
  }

  if (chapterContext.isUnavailable) {
    throw new Error(`This chapter is marked unavailable by MangaDex and cannot be exported to ${formatLabel}.`);
  }

  const pageSet = await getAtHomeChapterPages(chapterId, quality);
  if (pageSet.pages.length === 0) {
    throw new Error("No readable pages were returned by MangaDex for this chapter.");
  }

  const resolvedOutputDir = outputDir
    ? path.resolve(process.cwd(), outputDir)
    : DEFAULT_EXPORT_DIR;
  const baseName = getChapterBaseName(chapterContext);
  const outputPath = path.join(resolvedOutputDir, `${baseName}.${fileExtension}`);
  const tempDir = path.join(
    resolvedOutputDir,
    `.tmp-${chapterId.slice(0, 8)}-${Date.now()}`
  );

  return {
    chapterContext,
    pageSet,
    quality,
    outputPath,
    tempDir,
  };
}

async function downloadChapterPages(pageSet, tempDir) {
  await fsp.mkdir(tempDir, { recursive: true });
  const downloadedFiles = [];

  for (const page of pageSet.pages) {
    const paddedPageNumber = String(page.page).padStart(3, "0");
    const extension = getPageExtension(page.fileName);
    const downloadedFileName = `${paddedPageNumber}${extension}`;
    const downloadedFilePath = path.join(tempDir, downloadedFileName);
    const response = await axios.get(page.url, {
      responseType: "stream",
      timeout: 30000,
      headers: http.defaults.headers,
    });

    await pipeline(response.data, fs.createWriteStream(downloadedFilePath));
    downloadedFiles.push({
      sourcePath: downloadedFilePath,
      archivePath: downloadedFileName,
    });
  }

  return downloadedFiles;
}

async function exportChapterCbz(chapterId, options = {}) {
  const exportSetup = await prepareChapterExport(chapterId, options, "cbz");

  try {
    const archiveFiles = await downloadChapterPages(exportSetup.pageSet, exportSetup.tempDir);
    await writeCbzArchive(exportSetup.outputPath, archiveFiles);

    return {
      exportStatus: "success",
      chapterId: exportSetup.chapterContext.chapterId,
      mangaTitle: exportSetup.chapterContext.mangaTitle,
      chapter: exportSetup.chapterContext.chapter,
      title: exportSetup.chapterContext.title,
      quality: exportSetup.quality,
      outputPath: exportSetup.outputPath,
      fileName: path.basename(exportSetup.outputPath),
      format: "cbz",
      pageCount: exportSetup.pageSet.pages.length,
    };
  } catch (error) {
    await fsp.rm(exportSetup.outputPath, { force: true }).catch(() => {});
    throw error;
  } finally {
    await fsp.rm(exportSetup.tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function exportChapterPdf(chapterId, options = {}) {
  const exportSetup = await prepareChapterExport(chapterId, options, "pdf");

  try {
    const downloadedFiles = await downloadChapterPages(exportSetup.pageSet, exportSetup.tempDir);
    await writePdfDocument(exportSetup.outputPath, downloadedFiles);

    return {
      exportStatus: "success",
      chapterId: exportSetup.chapterContext.chapterId,
      mangaTitle: exportSetup.chapterContext.mangaTitle,
      chapter: exportSetup.chapterContext.chapter,
      title: exportSetup.chapterContext.title,
      quality: exportSetup.quality,
      outputPath: exportSetup.outputPath,
      fileName: path.basename(exportSetup.outputPath),
      format: "pdf",
      pageCount: exportSetup.pageSet.pages.length,
    };
  } catch (error) {
    await fsp.rm(exportSetup.outputPath, { force: true }).catch(() => {});
    throw error;
  } finally {
    await fsp.rm(exportSetup.tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

module.exports = {
  searchManga,
  getMangaDetails,
  getMangaFeed,
  getChapterAccessInfo,
  exportChapterCbz,
  exportChapterPdf,
};
