import type { Locator, Page } from "playwright-core";
import type { ChatGptWebAccountCapabilities } from "./chatgpt-web-models";

export const CHATGPT_TEMPORARY_CHAT_URL = "https://chatgpt.com/?temporary-chat=true";
export const CHATGPT_COMPOSER_SELECTOR = [
  '[data-testid="prompt-textarea"]',
  "#prompt-textarea",
  '[contenteditable="true"][data-lexical-editor="true"]',
  // Current ChatGPT shell: bare contenteditable textbox in a fieldset, no
  // prompt-textarea id/testid and no Lexical marker (observed 2026-12-28).
  '[contenteditable="true"][role="textbox"]',
].join(", ");

/**
 * Composer controls (Think, send, attachments, effort) live in the composer's
 * shell element: a form in the established UI, a fieldset in the current one.
 */
export function chatGptComposerContainer(composer: Locator): Locator {
  return composer.locator("xpath=ancestor::*[self::form or self::fieldset][1]");
}

/** Established UI: data-testid="send-button". Current shell: aria-label "Send". */
export function chatGptComposerSendButton(container: Locator): Locator {
  return container.getByTestId("send-button")
    .or(container.getByRole("button", { name: "Send", exact: true }));
}

export const CHATGPT_COMPOSER_EFFORT_CONTROL_SELECTOR = 'button[aria-haspopup="menu"][data-tone="neutral"]';
export const CHATGPT_HEADER_MODEL_CONTROL_SELECTOR = 'button[data-testid="model-switcher-dropdown-button"]';
export const CHATGPT_EFFORT_CONTROL_SELECTOR = [
  CHATGPT_COMPOSER_EFFORT_CONTROL_SELECTOR,
  CHATGPT_HEADER_MODEL_CONTROL_SELECTOR,
].join(", ");
export const CHATGPT_EFFORT_MENU_SELECTOR = [
  '[data-testid="composer-intelligence-picker-content"]:has([role="menuitemradio"], [data-model-reasoning-effort-slider])',
  '[role="menu"]:has([role="menuitemradio"], [data-model-reasoning-effort-slider])',
  '[role="group"]:has([role="menuitemradio"], [data-model-reasoning-effort-slider])',
].join(", ");
export const CHATGPT_EFFORT_ITEM_SELECTOR = '[role="menuitemradio"]';
export const CHATGPT_EFFORT_SLIDER_SELECTOR = '[data-model-reasoning-effort-slider] [role="slider"]';
export const CHATGPT_EFFORT_SLIDER_MAX_OPTIONS = 5;
export const CHATGPT_EFFORT_SLIDER_PREFERENCE_GRACE_MS = 750;
export const CHATGPT_STOP_BUTTON_SELECTOR = [
  '[data-testid="stop-button"]',
  'button[aria-label="Stop answering"]',
  'button[aria-label="Stop generating"]',
].join(", ");
// The current ChatGPT shell marks each exchange container with its turn state instead of
// exposing a stop-button testid while generation runs.
export const CHATGPT_GENERATION_RUNNING_SELECTOR = [
  CHATGPT_STOP_BUTTON_SELECTOR,
  '[data-talvt-turn-state]:not([data-talvt-turn-state="complete"])',
].join(", ");
export const CHATGPT_COMPLETION_ACTION_SELECTOR = [
  'button[data-testid="copy-turn-action-button"]',
  'button[aria-label="Copy"]',
].join(", ");
export const CHATGPT_ASSISTANT_TURN_SELECTOR = [
  '[data-testid^="conversation-turn-"][data-turn="assistant"]',
  '[data-testid^="conversation-turn-"][data-message-author-role="assistant"]',
  '[data-testid^="conversation-turn-"]:has([data-message-author-role="assistant"])',
  // Current shell: the exchange container carries the turn state and contains both the
  // assistant response and its completed-turn action row.
  '[data-talvt-turn-state]:has([data-chatgpt-assistant-response])',
].join(", ");
export const CHATGPT_USER_TURN_SELECTOR = [
  '[data-testid^="conversation-turn-"][data-turn="user"]',
  '[data-testid^="conversation-turn-"][data-message-author-role="user"]',
  '[data-testid^="conversation-turn-"]:has([data-message-author-role="user"])',
  '[data-accepted-prompt-id]',
].join(", ");

export interface ChatGptEffortSliderState {
  min: number;
  max: number;
  value: number;
}

function safeIntegerAttribute(value: string | null): number | undefined {
  if (value === null || !/^-?\d+$/.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

export function parseChatGptEffortSliderState(
  rawMin: string | null,
  rawMax: string | null,
  rawValue: string | null,
): ChatGptEffortSliderState | undefined {
  const min = safeIntegerAttribute(rawMin);
  const max = safeIntegerAttribute(rawMax);
  const value = safeIntegerAttribute(rawValue);
  if (min === undefined || max === undefined || value === undefined) return undefined;
  const optionCount = max - min + 1;
  if (optionCount < 1 || optionCount > CHATGPT_EFFORT_SLIDER_MAX_OPTIONS) return undefined;
  if (value < min || value > max) return undefined;
  return { min, max, value };
}

export function chatGptEffortControlIsClosed(
  ariaExpanded: string | null,
  dataState: string | null,
): boolean {
  return ariaExpanded === "false" || dataState === "closed";
}

async function anyVisible(locator: Locator): Promise<boolean> {
  const count = await locator.count();
  for (let index = 0; index < count; index += 1) {
    if (await locator.nth(index).isVisible().catch(() => false)) return true;
  }
  return false;
}

/**
 * Current ChatGPT can render the reasoning slider and model radio rows inside the same picker.
 * The radio rows often become visible first, so treating the first visible semantic control as
 * authoritative can misclassify model rows as effort options. Prefer the slider whenever it
 * appears within a short hydration window; radio items remain the legacy fallback.
 */
export async function preferChatGptEffortSlider(
  initialReady: "items" | "slider",
  slider: Pick<Locator, "isVisible">,
  graceMs = CHATGPT_EFFORT_SLIDER_PREFERENCE_GRACE_MS,
): Promise<"items" | "slider"> {
  if (initialReady === "slider") return "slider";
  const deadline = Date.now() + Math.max(0, graceMs);
  do {
    if (await slider.isVisible().catch(() => false)) return "slider";
    if (Date.now() >= deadline) break;
    await new Promise(resolveSleep => setTimeout(resolveSleep, 50));
  } while (Date.now() <= deadline);
  return "items";
}

export async function assertAuthenticatedChatGptPage(page: Page): Promise<void> {
  const composer = page.locator(
    CHATGPT_COMPOSER_SELECTOR,
  );
  if (!await anyVisible(composer)) {
    throw new Error("ChatGPT authentication could not be verified: no visible composer is present");
  }
}

export async function assertTemporaryChatPage(page: Page): Promise<void> {
  const url = new URL(page.url());
  const expected = new URL(CHATGPT_TEMPORARY_CHAT_URL);
  if (url.origin !== expected.origin || url.pathname !== expected.pathname || url.searchParams.get("temporary-chat") !== "true") {
    throw new Error(`ChatGPT left the isolated Temporary Chat surface (${page.url()})`);
  }
}

export async function detectChatGptAccountCapabilities(
  page: Page,
  options: { selectorTimeoutMs?: number; stableAbsenceMs?: number } = {},
): Promise<ChatGptWebAccountCapabilities> {
  const composers = page.locator(CHATGPT_COMPOSER_SELECTOR).filter({ visible: true });
  const composer = composers.last();
  const composerForm = chatGptComposerContainer(composer);
  const composerEffortControls = composerForm.locator(CHATGPT_COMPOSER_EFFORT_CONTROL_SELECTOR).filter({ visible: true });
  const headerModelControls = page.locator(CHATGPT_HEADER_MODEL_CONTROL_SELECTOR).filter({ visible: true });
  let effortButton: Locator | undefined;
  const deadline = Date.now() + (options.selectorTimeoutMs ?? 30_000);
  const stableAbsenceMs = options.stableAbsenceMs ?? 3_000;
  let absenceSince: number | undefined;
  let presenceObservations = 0;
  while (true) {
    const composerEffortCount = await composerEffortControls.count().catch(() => 0);
    const headerModelCount = await headerModelControls.count().catch(() => 0);
    effortButton = composerEffortCount > 0
      ? composerEffortControls.last()
      : headerModelCount > 0 ? headerModelControls.last() : undefined;
    const effortVisible = effortButton ? await effortButton.isVisible().catch(() => false) : false;
    if (effortVisible) {
      presenceObservations += 1;
      absenceSince = undefined;
      if (presenceObservations >= 2) break;
      await new Promise(resolveSleep => setTimeout(resolveSleep, 100));
      continue;
    }
    presenceObservations = 0;
    const composerReady = await composers.count().then(count => count === 1).catch(() => false);
    const formReady = await composerForm.count().then(count => count === 1).catch(() => false);
    const documentReady = await page.evaluate(() => document.readyState === "complete").catch(() => false);
    if (composerReady && formReady && documentReady) {
      absenceSince ??= Date.now();
      if (Date.now() - absenceSince >= stableAbsenceMs) {
        return { solAvailable: false, extraHighAvailable: false, proAvailable: false };
      }
    } else {
      absenceSince = undefined;
    }
    if (Date.now() >= deadline) {
      throw new Error("ChatGPT account capability probe did not reach a stable composer state");
    }
    await new Promise(resolveSleep => setTimeout(resolveSleep, 100));
  }
  if (!effortButton) throw new Error("ChatGPT account capability probe lost the model/effort control");
  const menu = page.locator(CHATGPT_EFFORT_MENU_SELECTOR).last();
  const menuVisible = await menu.isVisible().catch(() => false);
  const menuExpanded = await effortButton.getAttribute("aria-expanded").catch(() => null);
  const menuState = await effortButton.getAttribute("data-state").catch(() => null);
  // ChatGPT's exit animation can leave the old slider/menu rendered briefly after Escape. The
  // owner control is authoritative: a closed owner means that visible range is stale and must not
  // be selected while it is being removed from the DOM.
  if (chatGptEffortControlIsClosed(menuExpanded, menuState)
    || (!menuVisible && menuExpanded !== "true")) {
    await effortButton.press("Enter");
  }
  try {
    const efforts = menu.locator(CHATGPT_EFFORT_ITEM_SELECTOR);
    const slider = page.locator(CHATGPT_EFFORT_SLIDER_SELECTOR).filter({ visible: true }).last();
    const waitAbort = new AbortController();
    try {
      let ready = await Promise.race([
        efforts.first().waitFor({ state: "visible", timeout: 70_000, signal: waitAbort.signal })
          .then(() => "items" as const),
        slider.waitFor({ state: "visible", timeout: 70_000, signal: waitAbort.signal })
          .then(() => "slider" as const),
      ]);
      ready = await preferChatGptEffortSlider(ready, slider);
      if (ready === "items") {
        const count = await efforts.count();
        return {
          solAvailable: true,
          extraHighAvailable: count >= 4,
          proAvailable: count >= 5,
        };
      }
      const state = parseChatGptEffortSliderState(
        await slider.getAttribute("aria-valuemin"),
        await slider.getAttribute("aria-valuemax"),
        await slider.getAttribute("aria-valuenow"),
      );
      if (!state) throw new Error("ChatGPT effort slider exposed an invalid ARIA range");
      const optionCount = state.max - state.min + 1;
      return {
        solAvailable: true,
        extraHighAvailable: optionCount >= 4,
        proAvailable: optionCount >= 5,
      };
    } finally {
      waitAbort.abort();
    }
  } finally {
    await page.keyboard.press("Escape").catch(() => {});
  }
}
