import { describe, expect, test } from "bun:test";
import { linkifyChatGptMarkdown } from "../src/adapters/chatgpt-web/linkify";

const root = "C:\\Users\\Ian\\gotohp repair";

describe("linkifyChatGptMarkdown", () => {
  test("linkifies bare and code-span absolute Windows paths", () => {
    expect(linkifyChatGptMarkdown("Built C:\\Users\\Ian\\app\\tool.exe today."))
      .toBe("Built [tool.exe](C:/Users/Ian/app/tool.exe) today.");
    expect(linkifyChatGptMarkdown("See `C:/Users/Ian/project/upstream` for sources."))
      .toBe("See [upstream](C:/Users/Ian/project/upstream) for sources.");
  });

  test("resolves workspace-relative paths against the turn root", () => {
    expect(linkifyChatGptMarkdown("Binary: `upstream/bin/gotohp-cii-x64.exe`", root))
      .toBe("Binary: [gotohp-cii-x64.exe](C:/Users/Ian/gotohp%20repair/upstream/bin/gotohp-cii-x64.exe)");
    expect(linkifyChatGptMarkdown("Binary: upstream/bin/gotohp-cii-x64.exe ready", root))
      .toBe("Binary: [gotohp-cii-x64.exe](C:/Users/Ian/gotohp%20repair/upstream/bin/gotohp-cii-x64.exe) ready");
  });

  test("leaves relative paths alone when the root is unknown", () => {
    const text = "Binary: `upstream/bin/gotohp-cii-x64.exe`";
    expect(linkifyChatGptMarkdown(text)).toBe(text);
  });

  test("never touches existing links, code blocks, or branch names", () => {
    const text = [
      "[PR #133](https://github.com/owner/repo/pull/133) and [tool.exe](C:/a/tool.exe)",
      "Branch `codex/audit-and-fixes` is local.",
      "```text",
      "gotohp repair/ | upstream/ | core/",
      "C:\\Users\\Ian\\app\\tool.exe",
      "```",
    ].join("\n");
    expect(linkifyChatGptMarkdown(text, root)).toBe(text);
  });

  test("is idempotent", () => {
    const once = linkifyChatGptMarkdown("`upstream/bin/tool.exe` and C:\\a\\b.txt", root);
    expect(linkifyChatGptMarkdown(once, root)).toBe(once);
  });
});
