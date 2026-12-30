import { expect, test } from "bun:test";
import {
  appendChatGptCapturedFiles,
  chatGptHrefPattern,
  sanitizeChatGptCaptureFilename,
  selectChatGptDownloadCandidates,
  type ChatGptDownloadCandidateDescriptor,
} from "../src/adapters/chatgpt-web/file-capture";

function descriptor(
  partial: Partial<ChatGptDownloadCandidateDescriptor>,
): ChatGptDownloadCandidateDescriptor {
  return {
    index: 0,
    tag: "A",
    text: "",
    href: null,
    downloadAttr: null,
    ariaLabel: null,
    title: null,
    ...partial,
  };
}

test("detects sandbox, backend, download-attr, and labelled file links", () => {
  const candidates = selectChatGptDownloadCandidates([
    descriptor({ index: 0, text: "Download 226_tooth_gear_A1_04mm_adhesion_8mm_brim.3mf", href: "sandbox:/mnt/data/226_tooth_gear_A1_04mm_adhesion_8mm_brim.3mf" }),
    descriptor({ index: 1, tag: "BUTTON", text: "Download report.pdf" }),
    descriptor({ index: 2, text: "notes.txt", href: "https://chatgpt.com/backend-api/files/file-abc/download?token=secret" }),
    descriptor({ index: 3, text: "Get it", href: "https://chatgpt.com/x", downloadAttr: "data.csv" }),
    descriptor({ index: 4, text: "Download", href: "https://example.com/page.html" }),
    descriptor({ index: 5, text: "Copy", tag: "BUTTON" }),
    descriptor({ index: 6, text: "Source", href: "https://example.com/article" }),
  ]);
  expect(candidates.map(candidate => candidate.filename)).toEqual([
    "226_tooth_gear_A1_04mm_adhesion_8mm_brim.3mf",
    "report.pdf",
    "notes.txt",
    "data.csv",
  ]);
  expect(candidates[0]!.href).toBeNull();
  expect(candidates[2]!.href).toContain("backend-api");
  // Diagnostics never carry query tokens.
  expect(JSON.stringify(candidates.map(c => c.diagnostic))).not.toContain("secret");
});

test("href patterns strip query strings and long ids", () => {
  expect(chatGptHrefPattern("https://chatgpt.com/backend-api/files/abcdefghijklmnopqrstuvwxyz012345/download?sig=abc"))
    .toBe("https://chatgpt.com/backend-api/files/:id/download");
  expect(chatGptHrefPattern("sandbox:/mnt/data/x.3mf")).toBe("sandbox:");
  expect(chatGptHrefPattern(null)).toBeNull();
});

test("sanitizes filenames for Windows", () => {
  expect(sanitizeChatGptCaptureFilename("C:\\temp\\gear: v2?.3mf")).toBe("gear_ v2_.3mf");
  expect(sanitizeChatGptCaptureFilename("../../etc/passwd")).toBe("passwd");
  expect(sanitizeChatGptCaptureFilename("CON.txt")).toBe("_CON.txt");
  expect(sanitizeChatGptCaptureFilename("...")).toBe("chatgpt-download");
  expect(sanitizeChatGptCaptureFilename("a".repeat(300)).length).toBe(180);
});

test("appends captured and failed files to markdown", () => {
  const markdown = appendChatGptCapturedFiles("Done.\n", [
    { filename: "gear.3mf", savedPath: "C:\\Users\\Ian\\.codex-chatgpt-web\\downloads\\t1\\gear.3mf", bytes: 1234 },
    { filename: "lost.pdf", error: "HTTP 404" },
  ]);
  expect(markdown).toContain("Done.");
  expect(markdown).toContain("Files generated in ChatGPT were captured to this computer:");
  expect(markdown).toContain("- [gear.3mf](<C:/Users/Ian/.codex-chatgpt-web/downloads/t1/gear.3mf>) (1,234 bytes)");
  expect(markdown).toContain("lost.pdf — could not be captured");
  expect(appendChatGptCapturedFiles("Done.", [])).toBe("Done.");
});
