/**
 * Capture files ChatGPT generated inside the Temporary Chat.
 *
 * The bridge returns only response Markdown to Codex; a ChatGPT-native
 * download link/button would otherwise be discarded with the temporary
 * conversation and the file lost. After a turn completes the worker scans
 * the assistant response for download affordances, downloads what it can,
 * and appends the saved local paths to the returned Markdown.
 */

export const CHATGPT_FILE_CAPTURE_MAX_BYTES = 100 * 1024 * 1024;
export const CHATGPT_FILE_CAPTURE_MAX_FILES = 10;

export interface ChatGptDownloadCandidateDescriptor {
  /** Index among `a, button, [role="button"]` elements in the response. */
  index: number;
  tag: string;
  text: string;
  href: string | null;
  downloadAttr: string | null;
  ariaLabel: string | null;
  title: string | null;
}

export interface ChatGptDownloadCandidate {
  index: number;
  /** Best-effort filename (sanitized at save time). */
  filename: string;
  /** Absolute http(s) URL when the affordance is a plain link. */
  href: string | null;
  /** Privacy-bounded diagnostic shape: no query strings or tokens. */
  diagnostic: {
    tag: string;
    textChars: number;
    hrefPattern: string | null;
    hasDownloadAttr: boolean;
  };
}

export interface ChatGptCapturedFile {
  filename: string;
  savedPath?: string;
  bytes?: number;
  error?: string;
}

const FILENAME_PATTERN = /[\w][\w .()\-]{0,180}\.[A-Za-z0-9]{1,12}\b/;
// Extensions that are almost certainly page chrome / citations, not files.
const NON_FILE_EXTENSIONS = new Set(["html", "htm", "php", "aspx", "jsp"]);

function filenameFromText(text: string): string | null {
  const match = text.replace(/^\s*download\s+/i, "").match(FILENAME_PATTERN);
  if (!match) return null;
  const name = match[0].trim();
  const extension = name.split(".").pop()?.toLowerCase() ?? "";
  if (NON_FILE_EXTENSIONS.has(extension)) return null;
  return name;
}

function filenameFromHref(href: string): string | null {
  try {
    const url = new URL(href);
    const last = decodeURIComponent(url.pathname.split("/").filter(Boolean).pop() ?? "");
    return filenameFromText(last);
  } catch {
    return null;
  }
}

/** Reduce an href to origin + path shape; never log query tokens. */
export function chatGptHrefPattern(href: string | null): string | null {
  if (!href) return null;
  if (href.startsWith("sandbox:")) return "sandbox:";
  try {
    const url = new URL(href);
    const path = url.pathname
      .split("/")
      .map(segment => (/^[A-Za-z0-9_-]{24,}$/.test(segment) ? ":id" : segment))
      .join("/");
    return `${url.protocol}//${url.host}${path}`;
  } catch {
    return href.startsWith("sandbox:") ? "sandbox:" : "unparseable";
  }
}

export function isChatGptDownloadCandidate(
  descriptor: ChatGptDownloadCandidateDescriptor,
): ChatGptDownloadCandidate | null {
  const text = descriptor.text.trim();
  const label = `${text} ${descriptor.ariaLabel ?? ""} ${descriptor.title ?? ""}`.trim();
  const href = descriptor.href;
  const sandboxLink = href?.startsWith("sandbox:") === true
    || href?.includes("/mnt/data/") === true;
  const backendDownload = href !== null
    && /\/backend-api\//.test(href)
    && /(download|file)/i.test(href);
  const hasDownloadAttr = descriptor.downloadAttr !== null;
  const downloadLabel = /\bdownload\b/i.test(label);
  const filename = (descriptor.downloadAttr && filenameFromText(descriptor.downloadAttr))
    || filenameFromText(label)
    || (href ? filenameFromHref(href) : null);

  const qualifies = sandboxLink
    || backendDownload
    || hasDownloadAttr
    || (downloadLabel && filename !== null);
  if (!qualifies) return null;
  // A bare "Download" label with no filename anywhere is too weak to click.
  if (!filename && !sandboxLink && !backendDownload) return null;

  let absoluteHref: string | null = null;
  if (href && /^https?:\/\//i.test(href)) absoluteHref = href;
  return {
    index: descriptor.index,
    filename: filename ?? "chatgpt-download",
    href: absoluteHref,
    diagnostic: {
      tag: descriptor.tag.toLowerCase(),
      textChars: text.length,
      hrefPattern: chatGptHrefPattern(href),
      hasDownloadAttr,
    },
  };
}

export function selectChatGptDownloadCandidates(
  descriptors: readonly ChatGptDownloadCandidateDescriptor[],
): ChatGptDownloadCandidate[] {
  const seen = new Set<string>();
  const candidates: ChatGptDownloadCandidate[] = [];
  for (const descriptor of descriptors) {
    const candidate = isChatGptDownloadCandidate(descriptor);
    if (!candidate) continue;
    const key = `${candidate.filename}\n${candidate.href ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    candidates.push(candidate);
    if (candidates.length >= CHATGPT_FILE_CAPTURE_MAX_FILES) break;
  }
  return candidates;
}

/** Make a filename safe to write on Windows/macOS/Linux. */
export function sanitizeChatGptCaptureFilename(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? "";
  const cleaned = base
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_")
    .replace(/\s+/g, " ")
    .replace(/^\.+/, "")
    .replace(/[. ]+$/, "")
    .trim();
  const safe = cleaned || "chatgpt-download";
  // Windows reserved device names.
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(safe)) return `_${safe}`;
  return safe.slice(0, 180);
}

export function appendChatGptCapturedFiles(
  markdown: string,
  captured: readonly ChatGptCapturedFile[],
): string {
  if (captured.length === 0) return markdown;
  const lines = captured.map(file => file.savedPath
    ? `- [${file.filename.replace(/([\[\]])/g, "\\$1")}](<${file.savedPath.replaceAll("\\", "/")}>)${file.bytes !== undefined ? ` (${file.bytes.toLocaleString("en-US")} bytes)` : ""}`
    : `- ${file.filename} — could not be captured from the ChatGPT temporary chat${file.error ? ` (${file.error})` : ""}; recreate it with the local tools if it is still needed.`);
  const section = [
    "",
    "Files generated in ChatGPT were captured to this computer:",
    ...lines,
  ].join("\n");
  return `${markdown.replace(/\s+$/, "")}\n${section}\n`;
}
