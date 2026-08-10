import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { createWorker } from "tesseract.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OCR_DATA_DIR = path.join(__dirname, "ocr_data");
const OCR_CACHE_DIR = path.join(__dirname, "ocr_cache");
const CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

let workerPromise = null;
let recognizeChain = Promise.resolve();

function classifyMediaUrl(url) {
  const pathPart = String(url || "").split(/[?#]/)[0] || "";
  const ext = (pathPart.match(/\.([a-zA-Z0-9]+)$/) || [])[1] || "";
  if (/^(mp4|webm|mov|m4v|ogg|ogv)$/i.test(ext)) return "video";
  return "image";
}

export function extractMedia(markdown) {
  const source = String(markdown || "");
  const out = [];
  const seen = new Set();
  const push = (url, alt, title, type, raw) => {
    const clean = String(url || "").trim().replace(/^<|>$/g, "");
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    out.push({
      url: clean,
      alt: String(alt || "").trim(),
      title: String(title || "").trim(),
      type: type || classifyMediaUrl(clean),
      raw: raw || "",
    });
  };
  let m;
  // wiki 格式：![[url '标题']] / [[url '标题']]
  const wikiRe = /!?\[\[\s*([^\s\]]+)(?:\s+['"]([^'"]*)['"])?\s*\]\]/g;
  while ((m = wikiRe.exec(source)) !== null) {
    push(m[1], m[2] || "", m[2] || "", "", m[0]);
  }
  // 标准 Markdown 图片：![alt](url "title")
  const stdRe = /!\[([^\]]*)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)/g;
  while ((m = stdRe.exec(source)) !== null) {
    push(m[2], m[1] || "", m[3] || "", "", m[0]);
  }
  // HTML：<img src> / <video src>
  const htmlRe = /<(img|video)\b[^>]*?\bsrc\s*=\s*["']([^"']+)["'][^>]*>/gi;
  while ((m = htmlRe.exec(source)) !== null) {
    push(m[2], "", "", /^img$/i.test(m[1]) ? "image" : "video", m[0]);
  }
  return out;
}

export function extractImages(markdown) {
  return extractMedia(markdown).filter((media) => media.type !== "video");
}

async function ensureWorker() {
  if (!workerPromise) {
    workerPromise = (async () => {
      try {
        await fs.mkdir(OCR_CACHE_DIR, { recursive: true });
      } catch {}
      return createWorker("chi_sim", 1, {
        langPath: OCR_DATA_DIR,
        cachePath: OCR_CACHE_DIR,
        gzip: false,
        logger: () => {},
      });
    })();
  }
  return workerPromise;
}

function enqueueRecognize(worker, input) {
  const run = recognizeChain.then(() => worker.recognize(input));
  recognizeChain = run.then(() => {}, () => {});
  return run;
}

function cacheFileFor(url) {
  const hash = createHash("sha256").update(String(url || "")).digest("hex").slice(0, 24);
  return path.join(OCR_CACHE_DIR, `${hash}.json`);
}

async function readCache(url) {
  try {
    const raw = await fs.readFile(cacheFileFor(url), "utf8");
    const entry = JSON.parse(raw);
    if (entry && entry.ok && entry.text && Date.now() - (entry.at || 0) < CACHE_TTL_MS) {
      return entry.text;
    }
  } catch {}
  return null;
}

async function writeCache(url, text) {
  try {
    await fs.mkdir(OCR_CACHE_DIR, { recursive: true });
    await fs.writeFile(cacheFileFor(url), JSON.stringify({ url, text, ok: true, at: Date.now() }), "utf8");
  } catch {}
}

async function downloadToTemp(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  let response;
  try {
    response = await fetch(url, {
      signal: controller.signal,
      redirect: "follow",
      headers: { "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) tanyu-ocr" },
    });
  } finally {
    clearTimeout(timer);
  }
  if (!response.ok) throw new Error(`图片下载失败（HTTP ${response.status}）`);
  const buf = Buffer.from(await response.arrayBuffer());
  const urlPath = String(new URL(url).pathname || "");
  let ext = path.extname(urlPath).toLowerCase();
  if (!/^\.[a-z0-9]{1,6}$/.test(ext)) ext = ".png";
  const tmp = path.join(os.tmpdir(), `tanyu_ocr_${Date.now()}_${Math.random().toString(36).slice(2, 8)}${ext}`);
  await fs.writeFile(tmp, buf);
  return tmp;
}

export async function ocrImageUrl(url) {
  const cached = await readCache(url);
  if (cached) return { ok: true, text: cached, cached: true };
  const tmp = await downloadToTemp(url);
  try {
    const worker = await ensureWorker();
    const { data } = await enqueueRecognize(worker, tmp);
    const text = cleanOcrText(data.text);
    if (!text) return { ok: false, text: "", error: "图片中没有识别出文字" };
    await writeCache(url, text);
    return { ok: true, text, cached: false };
  } finally {
    fs.unlink(tmp).catch(() => {});
  }
}

function cleanOcrText(text) {
  return String(text || "")
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join("\n");
}

export async function ocrImagesForContent(content, { concurrency = 2 } = {}) {
  const images = extractImages(content);
  if (!images.length) return [];
  const results = [];
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, images.length) }, async () => {
    while (cursor < images.length) {
      const idx = cursor++;
      const img = images[idx];
      try {
        const r = await ocrImageUrl(img.url);
        results[idx] = { url: img.url, alt: img.alt, title: img.title, ok: r.ok, text: r.ok ? r.text : "", error: r.ok ? "" : r.error, cached: r.cached || false };
      } catch (error) {
        results[idx] = { url: img.url, alt: img.alt, title: img.title, ok: false, text: "", error: String(error?.message || error) };
      }
    }
  });
  await Promise.all(workers);
  return results;
}

function buildMediaLine(media) {
  if (!media) return "";
  if (media.raw) return media.raw;
  if (media.type === "video") {
    return `![[${media.url}${media.title ? ` '${media.title}'` : ""}]]`;
  }
  return `![${media.alt}](${media.url}${media.title ? ` "${media.title}"` : ""})`;
}

const MEDIA_LINE_RE = /^\s*(?:\d+\s*[.、．]\s*)?(?:!?\[\[[^\]]+\]\]|!\[[^\]]*\]\([^)]*\)|<(?:img|video)\b[^>]*>)\s*$/i;
function isMediaLine(l) {
  return MEDIA_LINE_RE.test(String(l || ""));
}

export function preserveMediaInResult(result, originalContent) {
  const medias = extractMedia(originalContent);
  if (!medias.length) return String(result ?? "");
  const resultText = String(result ?? "");
  const missing = [];
  for (const media of medias) {
    if (!media.url) continue;
    if (resultText.includes(media.url)) continue;
    missing.push(buildMediaLine(media));
  }
  if (!missing.length) return resultText;
  return resultText.replace(/\s*$/, "") + "\n\n" + missing.join("\n") + "\n";
}

export function preserveImagesInResult(result, originalContent) {
  return preserveMediaInResult(result, originalContent);
}

// 判断逻辑模式：话术内容中「每一条话术」都必须带原片段的所有图片/视频。
// 逐条兜底补媒体：某条话术缺少原片段任一媒体 URL 时，自动在该条话术末尾补上全部媒体行。
export function preserveMediaPerLogicScript(result, originalContent) {
  const medias = extractMedia(originalContent);
  if (!medias.length) return String(result ?? "");
  const text = String(result ?? "");
  const lines = text.split(/\r?\n/);
  let contentIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (/^话术内容\s*[:：]?$/.test(String(lines[i] || "").trim())) {
      contentIdx = i;
      break;
    }
  }
  if (contentIdx < 0) return preserveMediaInResult(text, originalContent);

  const mediaLines = medias.map(buildMediaLine);
  const starts = [];
  for (let i = contentIdx + 1; i < lines.length; i++) {
    const l = String(lines[i] || "").trim();
    if (!l || /^<br\s*\/?>$/i.test(l) || isMediaLine(l)) continue;
    if (/^\d+\s*[.、．]/.test(l) || /^话术\s*[A-Z]\s*[:：]/.test(l)) starts.push(i);
  }
  if (!starts.length) return preserveMediaInResult(text, originalContent);

  const out = [];
  let cursor = 0;
  for (let b = 0; b < starts.length; b++) {
    const start = starts[b];
    const end = b + 1 < starts.length ? starts[b + 1] : lines.length;
    for (let i = cursor; i < start; i++) out.push(lines[i]);
    const block = lines.slice(start, end);
    const blockText = block.join("\n");
    const present = new Set(extractMedia(blockText).map((m) => m.url));
    const missing = [];
    medias.forEach((media, idx) => {
      if (media.url && !present.has(media.url)) missing.push(mediaLines[idx]);
    });
    for (const l of block) out.push(l);
    if (missing.length) {
      out.push("");
      for (const raw of missing) out.push(raw);
    }
    cursor = end;
  }
  for (let i = cursor; i < lines.length; i++) out.push(lines[i]);
  return out.join("\n");
}

export function buildOcrContextBlock(images) {
  const valid = Array.isArray(images) ? images.filter((img) => img && img.ok && String(img.text || "").trim()) : [];
  if (!valid.length) return "";
  const parts = valid.map((img, idx) => {
    const title = String(img.alt || img.title || img.url || `图片${idx + 1}`).trim();
    return `图片${idx + 1}（${title}）OCR 识别内容：\n${String(img.text).trim()}`;
  });
  return [
    "原知识片段包含图片。以下是图片的 OCR 识别内容（供解答图片中的参数、规格、说明等问题时直接使用；识别可能有误差，不确定的信息不要编造）：",
    parts.join("\n\n"),
  ].join("\n");
}

export function imagePreserveRule() {
  return "原知识片段包含图片时，在回复末尾必须原样保留每张图片（每张图片单独一行，格式如 ![商品详情](图片URL \"商品详情\")）；原片段包含视频时，在回复末尾原样保留视频行（格式如 ![[视频URL '视频标题']]）；图片/视频 Markdown 是唯一允许出现的 Markdown，除此之外不要输出其他 Markdown 格式；原片段没有图片/视频时不要输出。";
}

export async function ocrHealth() {
  try {
    const worker = await ensureWorker();
    return { ok: Boolean(worker), langPath: OCR_DATA_DIR };
  } catch (error) {
    return { ok: false, error: String(error?.message || error) };
  }
}
