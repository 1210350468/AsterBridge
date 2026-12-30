/**
 * Deterministic post-processing of assistant Markdown before it returns to Codex:
 * local Windows paths the model emitted as bare text or code spans become clickable
 * Markdown links. Conservative by design — fenced code blocks and existing links are
 * never touched, and workspace-relative paths are only resolved when the turn's
 * workspace root is known.
 */

const FENCED_BLOCK = /(^|\n)([ \t]{0,3}(?:```|~~~)[^\n]*\n[\s\S]*?(?:\n[ \t]{0,3}(?:```|~~~)[ \t]*(?=\n|$)|$))/g;
const EXISTING_LINK = /!?\[[^\]\n]*\]\([^)\n]*\)|<[a-z][a-z0-9+.-]*:[^>\s]+>/gi;
const CODE_SPAN = /`([^`\n]+)`/g;
const ABSOLUTE_PATH = /[A-Za-z]:(?:[\\/][^\s<>"'`)\]]*)+/g;
const RELATIVE_PATH = /(?<![\w./\\:-])((?:[\w.-]+\/)+[\w.-]+\.[A-Za-z0-9]{1,10})(?![\w./\\-])/g;
const RELATIVE_SEGMENTS = /^[\w.-]+(?:\/[\w.-]+)+\/?$/;

function trimTrailingPunctuation(path: string): { path: string; suffix: string } {
  let suffix = "";
  while (path.length > 3 && /[.,;:!?]$/.test(path)) {
    suffix = path.at(-1)! + suffix;
    path = path.slice(0, -1);
  }
  return { path, suffix };
}

function toLink(absolutePath: string): string {
  const forward = absolutePath.replaceAll("\\", "/").replace(/\/+$/, "");
  const basename = forward.split("/").filter(Boolean).at(-1) ?? forward;
  const label = basename.replaceAll("[", "\\[").replaceAll("]", "\\]");
  const href = forward
    .replaceAll(" ", "%20")
    .replaceAll("(", "%28")
    .replaceAll(")", "%29");
  return `[${label}](${href})`;
}

function isAbsoluteWindowsPath(value: string): boolean {
  return /^[A-Za-z]:(?:[\\/][^<>:"|?*\n]+)+$/.test(value.trim());
}

function resolveRelative(value: string, root: string | undefined): string | undefined {
  if (!root || !isAbsoluteWindowsPath(root)) return undefined;
  const relative = value.trim().replace(/^\.\//, "");
  if (!RELATIVE_SEGMENTS.test(relative)) return undefined;
  if (relative.split("/").some(segment => segment === "..")) return undefined;
  const last = relative.replace(/\/$/, "").split("/").at(-1) ?? "";
  // Require a file extension or an explicit trailing slash so ordinary prose
  // fragments and branch names are never rewritten.
  if (!relative.endsWith("/") && !/\.[A-Za-z0-9]{1,10}$/.test(last)) return undefined;
  return `${root.replace(/[\\/]+$/, "")}/${relative}`;
}

function linkifyCodeSpan(content: string, root: string | undefined): string | undefined {
  const value = content.trim();
  if (isAbsoluteWindowsPath(value)) return toLink(value);
  const resolved = resolveRelative(value, root);
  return resolved ? toLink(resolved) : undefined;
}

function linkifyProse(text: string, root: string | undefined): string {
  const protectedParts: string[] = [];
  const protect = (match: string): string => {
    protectedParts.push(match);
    return `\u0000${protectedParts.length - 1}\u0000`;
  };
  let out = text.replace(EXISTING_LINK, protect);
  out = out.replace(CODE_SPAN, (match, content: string) => {
    const linked = linkifyCodeSpan(content, root);
    return linked ? protect(linked) : match;
  });
  out = out.replace(ABSOLUTE_PATH, match => {
    const { path, suffix } = trimTrailingPunctuation(match);
    return isAbsoluteWindowsPath(path) ? protect(toLink(path)) + suffix : match;
  });
  if (root) {
    out = out.replace(RELATIVE_PATH, match => {
      const resolved = resolveRelative(match, root);
      return resolved ? protect(toLink(resolved)) : match;
    });
  }
  return out.replace(/\u0000(\d+)\u0000/g, (_, index: string) => protectedParts[Number(index)]!);
}

export function linkifyChatGptMarkdown(markdown: string, workspaceRoot?: string): string {
  if (!markdown) return markdown;
  const root = workspaceRoot?.trim() || undefined;
  let out = "";
  let lastIndex = 0;
  for (const match of markdown.matchAll(FENCED_BLOCK)) {
    const start = match.index + match[1]!.length;
    out += linkifyProse(markdown.slice(lastIndex, start), root);
    out += match[2]!;
    lastIndex = start + match[2]!.length;
  }
  out += linkifyProse(markdown.slice(lastIndex), root);
  return out;
}
