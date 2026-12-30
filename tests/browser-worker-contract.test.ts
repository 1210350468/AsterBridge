import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { Page } from "playwright-core";
import { CHATGPT_BROWSER_OBSERVATION_PROBE_TIMEOUT_MS, CHATGPT_COMPOSER_DOCUMENT_END_KEY, CHATGPT_MULTIPART_RESPONSE_DOM_GRACE_MS, CHATGPT_PROMPT_INSERT_CHUNK_CHARS, ChatGptBrowserObservationTimeoutError, ChatGptBrowserWorker, ChatGptPromptAttachmentIntegrityError, ChatGptSuspensionClock, ChatGptTurnDomHealthTracker, ChatGptVisibleTraceTracker, MAX_CHATGPT_BROWSER_PAGE_REBINDS, MAX_CHATGPT_BROWSER_TABS, assertChatGptWebInputWithinLimits, browserDiagnosticCheckpoint, browserDiagnosticIncludesScreenshot, browserStageTimeouts, chatGptFileAttachmentTimeoutMs, clickPickerTrigger, chatGptPhysicalTaskSurfacePlan, chatGptRetainedPageIsObservable, chatGptRetainedSurfaceEvictionCandidate, chatGptSendStageTimeoutMs, chatGptSubmissionEvidence, connectAfterClosingBrowserConnection, collapseRepeatedStatusPhrase, isChatGptTraceControl, isGenericThinkingStatus, redactChatGptUiDiagnostic, remainingStageBudgetMs, resolveBrowserConfig, resolveChatGptToolConfirmation, setChatGptThinkMode, setChatGptThinkModeViaMenuTrigger, stripChatGptTraceControlSuffix, throwIfChatGptLoggedOutSurface, throwIfChatGptRateLimitDialog, throwIfChatGptSessionFailureAlert, throwIfChatGptTerminalErrorAlert, withChatGptBrowserObservationTimeout } from "../src/adapters/chatgpt-web/browser-worker";
import { ChatGptWebAdapterError, chatGptStoppedThinkingError } from "../src/adapters/chatgpt-web/adapter-error";
import { CHATGPT_STOPPED_THINKING_LABELS, isChatGptStoppedThinkingLabel } from "../src/adapters/chatgpt-web/ui-labels";
import { CHATGPT_WEB_MODEL_ID } from "../src/adapters/chatgpt-web/model";
import { compileChatGptWebPrompt } from "../src/adapters/chatgpt-web/prompt";
import { CHATGPT_CONNECTOR_NAME, DEV_CHATGPT_CONNECTOR_NAME, defaultChromeExecutable, legacyChatGptConnectorMigrationMessage } from "../src/config";
import { parseChatGptEffortSliderState, resolveChatGptFileInput, scoreChatGptFileInput } from "../src/chatgpt-session";
import type { CodexParsedRequest } from "../src/types";

function personalizedTemporaryChatRole(
  _role: string,
  options: { name: string | RegExp },
) {
  const matches = typeof options.name === "string"
    ? options.name === "Personalized"
    : options.name.test("Personalized");
  return {
    filter: () => ({ count: async () => matches ? 1 : 0 }),
  };
}

test("browser turn orchestration retains owned prompt insertion and semantic submission", () => {
  const workerSource = readFileSync(new URL("../src/adapters/chatgpt-web/browser-worker.ts", import.meta.url), "utf8");
  const runBrowserTurn = workerSource.slice(workerSource.indexOf("  private async runBrowserTurn("));

  const sendAttachedPrompt = workerSource.slice(
    workerSource.indexOf("  private async sendAttachedPrompt("),
    workerSource.indexOf("  private async waitForMultipartAcknowledgement("),
  );
  expect(runBrowserTurn).toContain("return this.attachPromptWithCompactionRetry(");
  expect(runBrowserTurn).toContain("this.sendAttachedPrompt(");
  expect(runBrowserTurn).toContain("submissionBaseline,");
  expect(runBrowserTurn).toContain("recoverLauncherObservation,");
  expect(sendAttachedPrompt).toContain("chatGptComposerSendButton(chatGptComposerContainer(composer))");
  expect(sendAttachedPrompt).toContain('await sendButton.press("Enter")');
  expect(sendAttachedPrompt).toContain("return await this.waitForSubmissionAccepted(");
  expect(runBrowserTurn).not.toContain("userTurns.nth(initialUserTurnCount).waitFor");
  expect(workerSource).not.toMatch(/\bclipboard\b|pbcopy|pbpaste/i);
});

test("launcher DOM recovery is bounded and never opens a replacement before the stale connection closes", async () => {
  expect(CHATGPT_BROWSER_OBSERVATION_PROBE_TIMEOUT_MS).toBe(5_000);
  expect(MAX_CHATGPT_BROWSER_PAGE_REBINDS).toBe(2);
  await expect(withChatGptBrowserObservationTimeout(new Promise<never>(() => {}), 5))
    .rejects.toBeInstanceOf(ChatGptBrowserObservationTimeoutError);

  let replacements = 0;
  const disconnectFailure = new Error("stale CDP transport did not close");
  await expect(connectAfterClosingBrowserConnection(
    { close: async () => { throw disconnectFailure; } },
    async () => {
      replacements += 1;
      return "replacement";
    },
  )).rejects.toBe(disconnectFailure);
  expect(replacements).toBe(0);
});

test("an accepted send survives one stalled observation without pressing Send twice", async () => {
  type Baseline = {
    userTurns: unknown;
    responseTurns: unknown;
    initialUserTurnCount: number;
    initialResponseTurnCount: number;
  };
  const worker = ChatGptBrowserWorker.forProvider({
    adapter: "chatgpt-web",
    baseUrl: `browser://launcher-rebind-${Date.now()}-${Math.random()}`,
    chatgptWeb: { localToolsEnabled: false, solAvailable: true, proAvailable: true },
  }) as unknown as {
    activeComposer(page: Page): Promise<unknown>;
    currentSubmissionEvidence(): Promise<"user_turn">;
    sendAttachedPrompt(
      page: Page,
      baseline: Baseline,
      capture?: (checkpoint: string) => Promise<void>,
      signal?: AbortSignal,
      recover?: (
        attempt: number,
        cause: Error,
        baseline: Baseline,
        signal?: AbortSignal,
      ) => Promise<{ page: Page; baseline: Baseline }>,
    ): Promise<string>;
  };
  const hidden = {
    filter() { return this; },
    last() { return this; },
    isVisible: async () => false,
  };
  const firstPage = { locator: () => hidden } as unknown as Page;
  const reboundPage = { locator: () => hidden } as unknown as Page;
  let sendPresses = 0;
  const sendButton = {
    waitFor: async () => {},
    isEnabled: async () => true,
    press: async () => { sendPresses += 1; },
  };
  worker.activeComposer = async () => ({
    locator: () => ({
      getByTestId: () => ({ or: () => sendButton }),
      getByRole: () => sendButton,
    }),
  });
  let observations = 0;
  worker.currentSubmissionEvidence = async () => {
    observations += 1;
    if (observations === 1) throw new ChatGptBrowserObservationTimeoutError(5_000);
    return "user_turn";
  };
  const baseline: Baseline = {
    userTurns: {},
    responseTurns: {},
    initialUserTurnCount: 0,
    initialResponseTurnCount: 0,
  };
  let recoveries = 0;
  await expect(worker.sendAttachedPrompt(
    firstPage,
    baseline,
    undefined,
    undefined,
    async (attempt, cause, observedBaseline) => {
      recoveries += 1;
      expect(attempt).toBe(1);
      expect(cause).toBeInstanceOf(ChatGptBrowserObservationTimeoutError);
      expect(observedBaseline).toBe(baseline);
      return { page: reboundPage, baseline };
    },
  )).resolves.toBe("user_turn");
  expect(sendPresses).toBe(1);
  expect(observations).toBe(2);
  expect(recoveries).toBe(1);
});

test("accepted-send observation recovery stops after two exact-page rebinds", async () => {
  type Baseline = {
    userTurns: unknown;
    responseTurns: unknown;
    initialUserTurnCount: number;
    initialResponseTurnCount: number;
  };
  const worker = ChatGptBrowserWorker.forProvider({
    adapter: "chatgpt-web",
    baseUrl: `browser://launcher-rebind-budget-${Date.now()}-${Math.random()}`,
    chatgptWeb: { localToolsEnabled: false, solAvailable: true, proAvailable: true },
  }) as unknown as {
    currentSubmissionEvidence(): Promise<never>;
    waitForSubmissionAccepted(
      page: Page,
      baseline: Baseline,
      signal?: AbortSignal,
      recover?: (
        attempt: number,
        cause: Error,
        baseline: Baseline,
        signal?: AbortSignal,
      ) => Promise<{ page: Page; baseline: Baseline }>,
    ): Promise<unknown>;
  };
  worker.currentSubmissionEvidence = async () => {
    throw new ChatGptBrowserObservationTimeoutError(5_000);
  };
  const hidden = {
    filter() { return this; },
    last() { return this; },
    isVisible: async () => false,
  };
  const page = { locator: () => hidden } as unknown as Page;
  const baseline: Baseline = {
    userTurns: {},
    responseTurns: {},
    initialUserTurnCount: 0,
    initialResponseTurnCount: 0,
  };
  const attempts: number[] = [];
  await expect(worker.waitForSubmissionAccepted(
    page,
    baseline,
    undefined,
    async attempt => {
      attempts.push(attempt);
      return { page, baseline };
    },
  )).rejects.toThrow("DOM remained unresponsive after 2 same-page rebinds");
  expect(attempts).toEqual([1, 2]);
});

test("Bigger Context stages inert parts before the final task-bearing commit", () => {
  const workerSource = readFileSync(new URL("../src/adapters/chatgpt-web/browser-worker.ts", import.meta.url), "utf8");
  const runBrowserTurn = workerSource.slice(workerSource.indexOf("  private async runBrowserTurn("));
  const acknowledgement = workerSource.slice(
    workerSource.indexOf("  private async waitForMultipartAcknowledgement("),
    workerSource.indexOf("  private async attachedPromptText("),
  );

  expect(runBrowserTurn).toContain("prepared.multipart.parts.slice(0, -1)");
  expect(runBrowserTurn).toContain("formatChatGptWebMultipartStage(");
  expect(runBrowserTurn).toContain("formatChatGptWebMultipartCommit(");
  expect(runBrowserTurn).toContain("stageSignal => this.attachPrompt(");
  expect(runBrowserTurn).toMatch(/stage\.text,\r?\n\s+false,/);
  expect(runBrowserTurn).toContain("const finalPrompt = multipartFinalPrompt ?? prepared.text");
  expect(runBrowserTurn).toContain("final_part_effort_selection");
  expect(acknowledgement).toContain("actual !== stage.acknowledgement");
  expect(acknowledgement).toContain('code: "multipart_protocol_violation"');
  expect(acknowledgement).toContain("CHATGPT_MULTIPART_RESPONSE_DOM_GRACE_MS");
  expect(acknowledgement).toContain("freshResponseTurn");
  expect(CHATGPT_MULTIPART_RESPONSE_DOM_GRACE_MS).toBeGreaterThan(60_000);
  expect(CHATGPT_MULTIPART_RESPONSE_DOM_GRACE_MS).toBe(browserStageTimeouts.multipartStageSend);
  expect(browserStageTimeouts.multipartStageAcknowledgement).toBe(CHATGPT_MULTIPART_RESPONSE_DOM_GRACE_MS);
});

 test("browser stage budgets refund system suspension instead of expiring on wake", () => {
  const clock = new ChatGptSuspensionClock(1_000, 5_000);
  clock.tick(1_000);
  clock.tick(2_000);
  clock.tick(12_000);
  expect(clock.suspendedMs()).toBe(9_000);
  expect(remainingStageBudgetMs(10_000, 12_000, clock.suspendedMs())).toBe(7_000);
  expect(remainingStageBudgetMs(10_000, 20_000, clock.suspendedMs())).toBe(0);
});

test("response DOM inspection distinguishes absence from a failed read of an existing assistant turn", async () => {
  const responseDomSnapshot = (ChatGptBrowserWorker.prototype as unknown as {
    responseDomSnapshot(responseTurn: unknown, presenceTimeoutMs?: number): Promise<{ responsePresent: boolean }>;
  }).responseDomSnapshot;
  const page = { isClosed: () => false };

  let absentEvaluateCalls = 0;
  const absent = await responseDomSnapshot.call({}, {
    page: () => page,
    count: async () => 0,
    evaluate: async () => {
      absentEvaluateCalls += 1;
      throw new Error("must not inspect an absent turn");
    },
  });
  expect(absent.responsePresent).toBeFalse();
  expect(absentEvaluateCalls).toBe(0);

  let caught: unknown;
  try {
    await responseDomSnapshot.call({}, {
      page: () => page,
      count: async () => 1,
      evaluate: async () => { throw new Error("simulated heavy DOM timeout"); },
    });
  } catch (error) {
    caught = error;
  }
  expect(caught).toMatchObject({
    status: 500,
    errorType: "proxy_error",
    code: "response_dom_read_error",
    retryable: false,
  });
  expect((caught as Error).message).toContain("response DOM exists but could not be inspected");

  const stalledPresence = new Promise<number>(() => {});
  caught = undefined;
  try {
    await responseDomSnapshot.call({}, {
      page: () => page,
      count: async () => await stalledPresence,
      evaluate: async () => { throw new Error("must not inspect before presence resolves"); },
    }, 10);
  } catch (error) {
    caught = error;
  }
  expect(caught).toMatchObject({
    status: 500,
    errorType: "proxy_error",
    code: "response_dom_read_error",
    retryable: false,
  });
  expect((caught as Error).message).toContain("presence check timed out after 10ms");
  expect((caught as Error).cause).toBeInstanceOf(Error);
});

test("browser turns run concurrently up to the five-tab limit", async () => {
  expect(MAX_CHATGPT_BROWSER_TABS).toBe(5);
  const releases = new Map<string, () => void>();
  const worker = Object.assign(Object.create(ChatGptBrowserWorker.prototype), {
    config: { browserHost: "managed-chrome" },
    activeRuns: new Map(),
    activeRunConversationKeys: new Map(),
    retainedExternalPages: new Map(),
    conversationTails: new Map(),
    runExclusive: (turn: { traceId: string }) => new Promise<string>(resolve => {
      releases.set(turn.traceId, () => resolve(turn.traceId));
    }),
  }) as ChatGptBrowserWorker;
  const browserTurn = (traceId: string) => ({
    traceId,
    modelId: "chatgpt-web/high",
    capabilities: { localToolsEnabled: false, solAvailable: true, proAvailable: true },
    prepare: async () => ({ text: traceId, images: [], release() {} }),
    onTextDelta() {},
  });

  const active = Array.from({ length: 5 }, (_unused, index) => worker.run(browserTurn(`trace_${index + 1}`)));
  await Promise.resolve();
  expect(releases.size).toBe(5);
  await expect(worker.run(browserTurn("trace_6"))).rejects.toThrow("at most 5 simultaneous browser turns");

  releases.get("trace_1")?.();
  await active[0];
  const sixth = worker.run(browserTurn("trace_6"));
  await Promise.resolve();
  expect(releases.has("trace_6")).toBeTrue();
  for (const traceId of ["trace_2", "trace_3", "trace_4", "trace_5", "trace_6"]) {
    releases.get(traceId)?.();
  }
  await Promise.all([...active.slice(1), sixth]);
});

test("retained external turns do not start the next conversation round before the prior result settles", async () => {
  const starts: string[] = [];
  const releases = new Map<string, () => void>();
  const worker = Object.assign(Object.create(ChatGptBrowserWorker.prototype), {
    config: { browserHost: "roxybrowser" },
    activeRuns: new Map(),
    activeRunConversationKeys: new Map(),
    retainedExternalPages: new Map(),
    conversationTails: new Map(),
    runExclusive: (turn: { traceId: string }) => new Promise<string>(resolve => {
      starts.push(turn.traceId);
      releases.set(turn.traceId, () => resolve(turn.traceId));
    }),
  }) as ChatGptBrowserWorker;
  const browserTurn = (traceId: string) => ({
    traceId,
    modelId: "gpt-5.6-sol",
    capabilities: { localToolsEnabled: false, solAvailable: true, proAvailable: true },
    prepare: async () => ({ text: traceId, images: [], release() {} }),
    conversationKey: "same-retained-conversation",
    onTextDelta() {},
  });

  const first = worker.run(browserTurn("retained_1"));
  await Promise.resolve();
  await Promise.resolve();
  expect(starts).toEqual(["retained_1"]);

  const second = worker.run(browserTurn("retained_2"));
  await Promise.resolve();
  await Promise.resolve();
  expect(starts).toEqual(["retained_1"]);

  releases.get("retained_1")?.();
  await first;
  await Promise.resolve();
  await Promise.resolve();
  expect(starts).toEqual(["retained_1", "retained_2"]);
  releases.get("retained_2")?.();
  await second;
});

test("retained surface eviction selects the oldest idle conversation only", () => {
  expect(chatGptPhysicalTaskSurfacePlan(["a", "b", "c"], ["a"], "d")).toEqual({
    occupied: 3,
    needsNewPhysicalSlot: true,
  });
  expect(chatGptRetainedSurfaceEvictionCandidate(["a", "b", "c"], ["a"], "d")).toBe("b");
  expect(chatGptRetainedSurfaceEvictionCandidate(["a", "b", "c"], ["a", "b", "c"], "d")).toBeUndefined();
});

test("retained external pages must still answer a bounded DOM probe before reuse", async () => {
  await expect(chatGptRetainedPageIsObservable({
    isClosed: () => false,
    evaluate: async () => "complete",
  } as never, 25)).resolves.toBeTrue();

  await expect(chatGptRetainedPageIsObservable({
    isClosed: () => true,
    evaluate: async () => { throw new Error("must not evaluate a closed page"); },
  } as never, 25)).resolves.toBeFalse();

  await expect(chatGptRetainedPageIsObservable({
    isClosed: () => false,
    evaluate: async () => await new Promise<never>(() => {}),
  } as never, 10)).resolves.toBeFalse();
});

test("a response DOM transport failure defers shared external-browser reset until the next sole turn", async () => {
  let closes = 0;
  const staleBrowser = {
    isConnected: () => true,
    close: async () => { closes += 1; },
  };
  const worker = Object.assign(Object.create(ChatGptBrowserWorker.prototype), {
    config: {
      browserHost: "roxybrowser",
      roxyBrowserProfileId: "profile",
      roxyBrowserDataDir: "data",
      roxyBrowserAutoOpen: false,
      roxyBrowserApiHost: "http://127.0.0.1:50000",
      roxyBrowserApiKeyFile: "key",
    },
    browser: staleBrowser,
    context: {},
    page: {},
    managedBrowserReady: Promise.resolve({ browser: staleBrowser, context: {} }),
    externalBrowserResetPending: false,
    retainedExternalPages: new Map([["retained", {}]]),
    activeRuns: new Map([["current", Promise.resolve("done")]]),
  }) as unknown as {
    externalBrowserResetPending: boolean;
    markExternalBrowserConnectionSuspect(error: unknown): void;
    resetSuspectExternalBrowserConnectionIfSafe(): Promise<boolean>;
  };
  worker.markExternalBrowserConnectionSuspect(new ChatGptWebAdapterError("DOM stalled", {
    status: 500,
    errorType: "proxy_error",
    code: "response_dom_read_error",
    retryable: false,
  }));
  expect(worker.externalBrowserResetPending).toBeTrue();

  // A second concurrent owner means the shared transport must remain untouched.
  (worker as unknown as { activeRuns: Map<string, Promise<string>> }).activeRuns.set("other", Promise.resolve("done"));
  await expect(worker.resetSuspectExternalBrowserConnectionIfSafe()).resolves.toBeFalse();
  expect(closes).toBe(0);
  expect(worker.externalBrowserResetPending).toBeTrue();

  // The next sole owner may safely disconnect the stale Playwright transport before rediscovery.
  (worker as unknown as { activeRuns: Map<string, Promise<string>> }).activeRuns.delete("other");
  await expect(worker.resetSuspectExternalBrowserConnectionIfSafe()).resolves.toBeTrue();
  expect(closes).toBe(1);
  expect(worker.externalBrowserResetPending).toBeFalse();
  expect((worker as unknown as { retainedExternalPages: Map<string, unknown> }).retainedExternalPages.size).toBe(0);
});

test("multi-image stages receive bounded adaptive upload and submission budgets", () => {
  expect(chatGptFileAttachmentTimeoutMs(0, 0)).toBe(120_000);
  expect(chatGptSendStageTimeoutMs(0, 0)).toBe(20_000);
  expect(chatGptFileAttachmentTimeoutMs(8, 8_000_000)).toBe(190_000);
  expect(chatGptSendStageTimeoutMs(8, 8_000_000)).toBe(94_000);
  expect(chatGptFileAttachmentTimeoutMs(10, 50_000_000)).toBe(300_000);
  expect(chatGptSendStageTimeoutMs(10, 50_000_000)).toBe(120_000);
});

test("external maintenance evicts an idle fifth retained page and always closes its ephemeral page", async () => {
  const closed: string[] = [];
  const retainedExternalPages = new Map(Array.from({ length: 5 }, (_unused, index) => {
    const key = String.fromCharCode(97 + index);
    let pageClosed = false;
    return [key, {
      isClosed: () => pageClosed,
      close: async () => { pageClosed = true; closed.push(key); },
    }];
  }));
  let maintenanceClosed = false;
  const maintenancePage = {
    isClosed: () => maintenanceClosed,
    close: async () => { maintenanceClosed = true; closed.push("maintenance"); },
  };
  const worker = Object.assign(Object.create(ChatGptBrowserWorker.prototype), {
    config: { browserHost: "roxybrowser" },
    activeRuns: new Map(),
    activeRunConversationKeys: new Map(),
    retainedExternalPages,
    maintenanceTail: Promise.resolve(),
    page: undefined,
  });
  const enqueueMaintenance = (ChatGptBrowserWorker.prototype as unknown as {
    enqueueMaintenance<T>(name: string, action: () => Promise<T>): Promise<T>;
  }).enqueueMaintenance;

  const result = await enqueueMaintenance.call(worker, "test", async () => {
    worker.page = maintenancePage;
    return "ok";
  });

  expect(result).toBe("ok");
  expect(closed).toEqual(["a", "maintenance"]);
  expect(retainedExternalPages.size).toBe(4);
  expect(worker.page).toBeUndefined();
});

test("external maintenance closes its page even when the probe fails", async () => {
  let maintenanceClosed = false;
  const maintenancePage = {
    isClosed: () => maintenanceClosed,
    close: async () => { maintenanceClosed = true; },
  };
  const worker = Object.assign(Object.create(ChatGptBrowserWorker.prototype), {
    config: { browserHost: "system-browser" },
    activeRuns: new Map(),
    activeRunConversationKeys: new Map(),
    retainedExternalPages: new Map(),
    maintenanceTail: Promise.resolve(),
    page: undefined,
  });
  const enqueueMaintenance = (ChatGptBrowserWorker.prototype as unknown as {
    enqueueMaintenance<T>(name: string, action: () => Promise<T>): Promise<T>;
  }).enqueueMaintenance;

  await expect(enqueueMaintenance.call(worker, "failing probe", async () => {
    worker.page = maintenancePage;
    throw new Error("probe failed");
  })).rejects.toThrow("probe failed");
  expect(maintenanceClosed).toBe(true);
  expect(worker.page).toBeUndefined();
});

test("a sixth external conversation evicts the oldest idle retained surface without raising the safety limit", async () => {
  const closed: string[] = [];
  const retainedExternalPages = new Map(Array.from({ length: 5 }, (_unused, index) => {
    const key = String.fromCharCode(97 + index);
    let pageClosed = false;
    return [key, {
      isClosed: () => pageClosed,
      close: async () => {
        pageClosed = true;
        closed.push(key);
      },
    }];
  }));
  const worker = Object.assign(Object.create(ChatGptBrowserWorker.prototype), {
    config: { browserHost: "roxybrowser" },
    activeRuns: new Map(),
    activeRunConversationKeys: new Map(),
    retainedExternalPages,
    conversationTails: new Map(),
    runExclusive: async (turn: { traceId: string }) => turn.traceId,
  }) as ChatGptBrowserWorker;
  const result = await worker.run({
    traceId: "trace_f",
    modelId: "chatgpt-web/high",
    capabilities: { localToolsEnabled: false, solAvailable: true, proAvailable: true },
    prepare: async () => ({ text: "new conversation", images: [], release() {} }),
    onTextDelta() {},
    retainConversation: true,
    conversationKey: "f",
  });

  expect(result).toBe("trace_f");
  expect(closed).toEqual(["a"]);
  expect(retainedExternalPages.has("a")).toBe(false);
  expect(retainedExternalPages.size).toBe(4);
});

test("browser turns have no absolute deadline unless one is explicitly configured", () => {
  const provider = { adapter: "chatgpt-web" as const, baseUrl: "browser://chatgpt" };
  expect(resolveBrowserConfig(provider).turnTimeoutMs).toBeUndefined();
  expect(resolveBrowserConfig({
    ...provider,
    chatgptWeb: { turnTimeoutMs: 123_000 },
  }).turnTimeoutMs).toBe(123_000);
  expect(() => resolveBrowserConfig({
    ...provider,
    chatgptWeb: { turnTimeoutMs: 0 },
  })).toThrow("turnTimeoutMs must be a positive finite number");
});

test("managed Chrome defaults follow the host platform", () => {
  expect(defaultChromeExecutable("darwin")).toBe("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome");
  expect(defaultChromeExecutable("linux")).toBe("/usr/bin/google-chrome");
  expect(defaultChromeExecutable("win32", "D:\\Program Files")).toBe(
    "D:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  );
  const provider = { adapter: "chatgpt-web" as const, baseUrl: "browser://chatgpt" };
  expect(resolveBrowserConfig(provider).chromeExecutablePath).toBe(defaultChromeExecutable());
  expect(resolveBrowserConfig(provider).appName).toBe(CHATGPT_CONNECTOR_NAME);
});

test("browser configuration rejects the retired connector identity before opening a turn", () => {
  expect(() => resolveBrowserConfig({
    adapter: "chatgpt-web",
    baseUrl: "browser://chatgpt",
    chatgptWeb: { appName: "Codex Native" },
  })).toThrow(/requires a newly created connector named "Codex Native3".*do not rename or refresh/s);
});

test("connector verification reports a legacy-only ChatGPT menu as a migration error", async () => {
  const connectorMentionFailure = (ChatGptBrowserWorker.prototype as unknown as {
    connectorMentionFailure(menuRows: unknown, triggerAttempts: number): Promise<string>;
  }).connectorMentionFailure;
  const message = await connectorMentionFailure.call({
    config: { appName: CHATGPT_CONNECTOR_NAME },
    connectorMentionRowTitles: async () => ["Codex Native", "Another connector"],
  }, {}, 4);

  expect(message).toContain('Legacy ChatGPT connector "Codex Native" was found');
  expect(message).toContain('newly created connector named "Codex Native3"');
  expect(message).toContain('do not rename or refresh "Codex Native"');
  expect(message).not.toContain("Another connector");

  const mixedMessage = await connectorMentionFailure.call({
    config: { appName: CHATGPT_CONNECTOR_NAME },
    connectorMentionRowTitles: async () => ["Codex Native", "Codex Native2"],
  }, {}, 4);
  expect(mixedMessage).toContain('Legacy ChatGPT connector "Codex Native" was found');
  expect(mixedMessage).toContain('newly created connector named "Codex Native3"');

  const native2Message = await connectorMentionFailure.call({
    config: { appName: CHATGPT_CONNECTOR_NAME },
    connectorMentionRowTitles: async () => ["Codex Native2"],
  }, {}, 4);
  expect(native2Message).toContain('Legacy ChatGPT connector "Codex Native2" was found');
  expect(native2Message).toContain('newly created connector named "Codex Native3"');
});

test("browser stage timeout aborts late page acquisition", async () => {
  let acquisitionAborted = false;
  const runStage = (ChatGptBrowserWorker.prototype as unknown as {
    runStage<T>(
      traceId: string,
      stage: string,
      timeoutMs: number,
      action: (signal: AbortSignal) => Promise<T>,
    ): Promise<T>;
  }).runStage;

  const result = runStage.call(
    {},
    "trace_timeout",
    "browser_page",
    10,
    async (signal) => await new Promise<string>((resolve) => {
      signal.addEventListener("abort", () => {
        acquisitionAborted = true;
        resolve("late page");
      }, { once: true });
    }),
  );

  await expect(result).rejects.toThrow("ChatGPT browser stage timed out: browser_page");
  expect(acquisitionAborted).toBeTrue();
});

test("closing the launcher page is an immediate terminal turn error", async () => {
  const responseDomSnapshot = (ChatGptBrowserWorker.prototype as unknown as {
    responseDomSnapshot(responseTurn: unknown): Promise<unknown>;
  }).responseDomSnapshot;
  const responseTurn = {
    evaluate: async () => { throw new Error("Target page has been closed"); },
    page: () => ({ isClosed: () => true }),
  };

  const error = await responseDomSnapshot.call({}, responseTurn).catch(cause => cause);
  expect(error).toBeInstanceOf(Error);
  expect(error).toMatchObject({
    status: 499,
    errorType: "client_closed_request",
    code: "client_cancelled",
    retryable: false,
  });
  expect((error as Error).message).toContain("turn was cancelled");
});

test("active composer resolution waits for exactly one visible editor", async () => {
  const composer = { id: "active" };
  const counts = [2, 1];
  const visibleComposers = {
    count: async () => counts.shift() ?? 1,
    first: () => composer,
  };
  const page = {
    locator: () => ({
      filter: (options: { visible: boolean }) => {
        expect(options).toEqual({ visible: true });
        return visibleComposers;
      },
    }),
  };
  const activeComposer = (ChatGptBrowserWorker.prototype as unknown as {
    activeComposer(page: unknown, timeoutMs?: number): Promise<unknown>;
  }).activeComposer;

  expect(await activeComposer.call({}, page, 500)).toBe(composer);
});

test("prompt verification accepts Lexical NBSP preservation without weakening other mismatches", async () => {
  // This reproduces a live macOS compaction failure where a 16k prompt prefix retained the same
  // UTF-16 length but Lexical exposed alternating NBSP/ASCII spaces inside a long indentation run.
  const expected = `prefix C\\n${" ".repeat(24)}suffix`;
  const observed = `prefix C\\n${"\u00A0 ".repeat(12)}suffix`;

  expect(observed.length).toBe(expected.length);
  expect(observed).not.toBe(expected);

  const worker = Object.assign(Object.create(ChatGptBrowserWorker.prototype), {
    attachedPromptText: async () => observed,
  }) as ChatGptBrowserWorker;

  const promptTextEquivalent = (ChatGptBrowserWorker.prototype as unknown as {
    promptTextEquivalent(expected: string, observed: string): boolean;
  }).promptTextEquivalent;

  expect(promptTextEquivalent.call(worker, expected, observed)).toBeTrue();

  // The allowance is intentionally directional and restricted to repeated ASCII-space runs.
  expect(promptTextEquivalent.call(worker, "a  b", "a\u00A0 b")).toBeTrue();
  expect(promptTextEquivalent.call(worker, "a b", "a\u00A0b")).toBeFalse();
  expect(promptTextEquivalent.call(worker, "a\u00A0b", "a b")).toBeFalse();

  // Chromium/Lexical may remove presentation selectors or NFC-compose canonically equivalent
  // Unicode while preserving the textual instruction. Those representation-only changes are safe.
  expect(promptTextEquivalent.call(worker, "warn ⚠️ now", "warn ⚠ now")).toBeTrue();
  expect(promptTextEquivalent.call(worker, "text ☀︎ now", "text ☀ now")).toBeTrue();
  expect(promptTextEquivalent.call(worker, "Cafe\u0301", "Café")).toBeTrue();
  expect(promptTextEquivalent.call(worker, "first\r\nsecond\r\nthird", "first\nsecond\nthird")).toBeTrue();
  expect(promptTextEquivalent.call(worker, "first\rsecond", "first\nsecond")).toBeTrue();

  // Other whitespace and ordinary text mutations must remain fail closed.
  expect(promptTextEquivalent.call(worker, "a b", "a\tb")).toBeFalse();
  expect(promptTextEquivalent.call(worker, "a\nb", "a b")).toBeFalse();
  expect(promptTextEquivalent.call(worker, "a\n\nb", "a\nb")).toBeFalse();
  expect(promptTextEquivalent.call(worker, "abc", "abd")).toBeFalse();
  expect(promptTextEquivalent.call(worker, "abc", "ab")).toBeFalse();
  expect(promptTextEquivalent.call(worker, "A‍B", "AB")).toBeFalse();

  const waitForPromptChunkAttached = (ChatGptBrowserWorker.prototype as unknown as {
    waitForPromptChunkAttached(
      page: Page,
      expected: string,
      abortSignal?: AbortSignal,
    ): Promise<void>;
  }).waitForPromptChunkAttached;

  const assertPromptAttached = (ChatGptBrowserWorker.prototype as unknown as {
    assertPromptAttached(
      page: Page,
      prompt: string,
      abortSignal?: AbortSignal,
    ): Promise<void>;
  }).assertPromptAttached;

  // Exercise both verification stages so this is not only a unit test of the comparator.
  await expect(
    waitForPromptChunkAttached.call(worker, {} as Page, expected),
  ).resolves.toBeUndefined();

  await expect(
    assertPromptAttached.call(worker, {} as Page, expected),
  ).resolves.toBeUndefined();
});

test("prompt attachment integrity failures are local non-retryable bridge errors", () => {
  const error = new ChatGptPromptAttachmentIntegrityError("composer truncated a prompt chunk");
  expect(error.status).toBe(500);
  expect(error.errorType).toBe("proxy_error");
  expect(error.code).toBe("prompt_attachment_integrity_error");
  expect(error.retryable).toBeFalse();
});

test("large read-only context is inserted as contiguous bounded edits before exact verification", async () => {
  const prompt = `Act as the model backend for the Codex task encoded below.\n${"x".repeat(819_343)}`;
  const calls: Array<[string, string?]> = [];
  let asserted = "";
  const composer = {
    fill: async (value: string) => { calls.push(["fill", value]); },
    focus: async () => { calls.push(["focus"]); },
  };
  const page = {
    keyboard: {
      insertText: async (value: string) => { calls.push(["insertText", value]); },
      press: async (value: string) => { calls.push(["press", value]); },
    },
  };
  const attachPrompt = (ChatGptBrowserWorker.prototype as unknown as {
    attachPrompt(page: unknown, prompt: string, localTools: boolean): Promise<void>;
  }).attachPrompt;
  const insertPromptText = (ChatGptBrowserWorker.prototype as unknown as {
    insertPromptText(page: unknown, text: string): Promise<void>;
  }).insertPromptText;

  await attachPrompt.call({
    activeComposer: async () => composer,
    insertPromptText,
    waitForPromptChunkAttached: async (_page: unknown, expected: string) => {
      calls.push(["chunkCommitted", String(expected.length)]);
    },
    reanchorPromptCaret: async () => { calls.push(["reanchor"]); },
    assertPromptAttached: async (_page: unknown, value: string) => { asserted = value; },
  }, page, prompt, false);

  const inserted = calls.filter(call => call[0] === "insertText").map(call => call[1] ?? "");
  expect(calls.slice(0, 2)).toEqual([["fill", ""], ["focus"]]);
  expect(inserted.every(chunk => chunk.length <= CHATGPT_PROMPT_INSERT_CHUNK_CHARS)).toBeTrue();
  expect(inserted.length).toBe(Math.ceil(prompt.length / CHATGPT_PROMPT_INSERT_CHUNK_CHARS));
  expect(inserted.join("")).toBe(prompt);
  const committed = calls.filter(call => call[0] === "chunkCommitted");
  expect(committed).toHaveLength(inserted.length);
  expect(committed.at(-1)).toEqual(["chunkCommitted", String(prompt.length)]);
  expect(calls.filter(call => call[0] === "reanchor")).toHaveLength(inserted.length - 1);
  expect(calls.filter(call => call[0] === "press")).toEqual([]);
  expect(asserted).toBe(prompt);
});

test("multi-chunk prompt insertion repairs a drifted Lexical caret after each exact prefix", async () => {
  const prompt = "a".repeat(CHATGPT_PROMPT_INSERT_CHUNK_CHARS)
    + "b".repeat(457);
  const calls: Array<[string, string?]> = [];
  let attached = "";
  let caret = 0;
  const page = {
    keyboard: {
      insertText: async (value: string) => {
        attached = `${attached.slice(0, caret)}${value}${attached.slice(caret)}`;
        caret += value.length;
        calls.push(["insertText", String(value.length)]);
      },
    },
  };
  const insertPromptText = (ChatGptBrowserWorker.prototype as unknown as {
    insertPromptText(page: unknown, text: string): Promise<void>;
  }).insertPromptText;

  await insertPromptText.call({
    waitForPromptChunkAttached: async (_page: unknown, expected: string) => {
      expect(attached).toBe(expected);
      caret = Math.max(0, attached.length - 16);
      calls.push(["chunkCommitted", String(expected.length)]);
    },
    reanchorPromptCaret: async () => {
      caret = attached.length;
      calls.push(["reanchor"]);
    },
  }, page, prompt);

  expect(attached).toBe(prompt);
  expect(calls).toEqual([
    ["insertText", String(CHATGPT_PROMPT_INSERT_CHUNK_CHARS)],
    ["chunkCommitted", String(CHATGPT_PROMPT_INSERT_CHUNK_CHARS)],
    ["reanchor"],
    ["insertText", "457"],
    ["chunkCommitted", String(CHATGPT_PROMPT_INSERT_CHUNK_CHARS + 457)],
  ]);
});

test("prompt insertion retries one proven no-op Lexical chunk without duplicating context", async () => {
  const prompt = "x".repeat(CHATGPT_PROMPT_INSERT_CHUNK_CHARS * 3 + 123);
  let attached = "";
  let swallowed = false;
  let insertCalls = 0;
  const page = {
    keyboard: {
      insertText: async (value: string) => {
        insertCalls += 1;
        if (!swallowed && attached.length === CHATGPT_PROMPT_INSERT_CHUNK_CHARS) {
          swallowed = true;
          return;
        }
        attached += value;
      },
    },
  };
  const insertPromptText = (ChatGptBrowserWorker.prototype as unknown as {
    insertPromptText(page: unknown, text: string): Promise<void>;
  }).insertPromptText;

  await insertPromptText.call({
    waitForPromptChunkAttached: async (_page: unknown, expected: string) => {
      if (attached !== expected) {
        throw new ChatGptPromptAttachmentIntegrityError(
          `chunk mismatch expected=${expected.length} actual=${attached.length}`,
        );
      }
    },
    attachedPromptText: async () => attached,
    promptTextEquivalent: (expected: string, observed: string) => expected === observed,
    reanchorPromptCaret: async () => {},
  }, page, prompt);

  expect(swallowed).toBeTrue();
  expect(insertCalls).toBe(Math.ceil(prompt.length / CHATGPT_PROMPT_INSERT_CHUNK_CHARS) + 1);
  expect(attached).toBe(prompt);
});

test("prompt insertion never retries a partially committed Lexical chunk", async () => {
  const prompt = "x".repeat(CHATGPT_PROMPT_INSERT_CHUNK_CHARS * 2 + 123);
  let attached = "";
  let insertCalls = 0;
  const page = {
    keyboard: {
      insertText: async (value: string) => {
        insertCalls += 1;
        if (attached.length === CHATGPT_PROMPT_INSERT_CHUNK_CHARS) {
          attached += value.slice(0, 100);
          return;
        }
        attached += value;
      },
    },
  };
  const insertPromptText = (ChatGptBrowserWorker.prototype as unknown as {
    insertPromptText(page: unknown, text: string): Promise<void>;
  }).insertPromptText;

  await expect(insertPromptText.call({
    waitForPromptChunkAttached: async (_page: unknown, expected: string) => {
      if (attached !== expected) {
        throw new ChatGptPromptAttachmentIntegrityError(
          `chunk mismatch expected=${expected.length} actual=${attached.length}`,
        );
      }
    },
    attachedPromptText: async () => attached,
    promptTextEquivalent: (expected: string, observed: string) => expected === observed,
    reanchorPromptCaret: async () => {},
  }, page, prompt)).rejects.toBeInstanceOf(ChatGptPromptAttachmentIntegrityError);
  expect(insertCalls).toBe(2);
  expect(attached.length).toBe(CHATGPT_PROMPT_INSERT_CHUNK_CHARS + 100);
});

test("prompt insertion avoids a native edit boundary inside a text token", async () => {
  const prompt = `${"x".repeat(CHATGPT_PROMPT_INSERT_CHUNK_CHARS - 100)} ${"tonumber".repeat(100)}`;
  const inserted: string[] = [];
  let attached = "";
  let sourceOffset = 0;
  const page = {
    keyboard: {
      insertText: async (value: string) => {
        inserted.push(value);
        const nextUnit = prompt[sourceOffset + value.length];
        const splitToken = /[\p{L}\p{N}_]/u.test(value.at(-1) ?? "")
          && /[\p{L}\p{N}_]/u.test(nextUnit ?? "");
        attached += splitToken ? `${value.slice(0, -1)}!` : value;
        sourceOffset += value.length;
      },
    },
  };
  const insertPromptText = (ChatGptBrowserWorker.prototype as unknown as {
    insertPromptText(page: unknown, text: string): Promise<void>;
  }).insertPromptText;

  await insertPromptText.call({
    waitForPromptChunkAttached: async (_page: unknown, expected: string) => {
      expect(attached).toBe(expected);
    },
    reanchorPromptCaret: async () => {},
  }, page, prompt);

  expect(inserted.join("")).toBe(prompt);
  expect(inserted[0]?.length).toBeLessThan(CHATGPT_PROMPT_INSERT_CHUNK_CHARS);
  expect(inserted[0]?.endsWith("x")).toBeTrue();
  expect(inserted[1]?.startsWith(" ")).toBeTrue();
  expect(attached).toBe(prompt);
});

test("compaction prompt attachment retries once only before submission evidence", async () => {
  const attachWithRetry = (ChatGptBrowserWorker.prototype as unknown as {
    attachPromptWithCompactionRetry(
      page: unknown,
      prompt: string,
      localTools: boolean,
      compaction: boolean,
      baseline: unknown,
      captureDiagnostic?: (checkpoint: string) => Promise<void>,
    ): Promise<void>;
  }).attachPromptWithCompactionRetry;
  const baseline = {
    userTurns: {},
    responseTurns: {},
    initialUserTurnCount: 0,
    initialResponseTurnCount: 0,
  };
  let attempts = 0;
  let resets = 0;
  const checkpoints: string[] = [];

  await attachWithRetry.call({
    attachPrompt: async () => {
      attempts += 1;
      if (attempts === 1) {
        throw new ChatGptPromptAttachmentIntegrityError(
          "ChatGPT composer did not commit a complete prompt insertion chunk (expectedChars=16000, actualChars=0, commonPrefixChars=0)",
        );
      }
    },
    currentSubmissionEvidence: async () => undefined,
    resetCompactionComposerForRetry: async () => { resets += 1; },
  }, {}, "compact prompt", false, true, baseline, async checkpoint => { checkpoints.push(checkpoint); });

  expect(attempts).toBe(2);
  expect(resets).toBe(1);
  expect(checkpoints).toEqual(["prompt-attachment-integrity-retry"]);

  let duplicateAttempts = 0;
  await expect(attachWithRetry.call({
    attachPrompt: async () => {
      duplicateAttempts += 1;
      throw new ChatGptPromptAttachmentIntegrityError("composer cleared");
    },
    currentSubmissionEvidence: async () => "user_turn",
    resetCompactionComposerForRetry: async () => { throw new Error("must not reset"); },
  }, {}, "compact prompt", false, true, baseline)).rejects.toThrow("refused to insert or send");
  expect(duplicateAttempts).toBe(1);

  let normalAttempts = 0;
  await expect(attachWithRetry.call({
    attachPrompt: async () => {
      normalAttempts += 1;
      throw new ChatGptPromptAttachmentIntegrityError("composer cleared");
    },
  }, {}, "normal prompt", false, false, baseline)).rejects.toThrow("composer cleared");
  expect(normalAttempts).toBe(1);
});

test("prompt insertion never sends the six-figure native edit that rewrites the first 100k prefix", async () => {
  const prompt = "x".repeat(100_000) + "tail";
  let attached = "";
  let caret = 0;
  const nativeEditSizes: number[] = [];
  const page = {
    keyboard: {
      insertText: async (value: string) => {
        nativeEditSizes.push(value.length);
        // Model the exact v2.1.8 failure boundary: one six-figure native edit preserves length but
        // rewrites content twelve units before its end. The bounded transport must never invoke it.
        const committed = value.length >= 100_000
          ? `${value.slice(0, value.length - 12)}!${value.slice(value.length - 11)}`
          : value;
        attached = `${attached.slice(0, caret)}${committed}${attached.slice(caret)}`;
        caret += committed.length;
      },
    },
  };
  const insertPromptText = (ChatGptBrowserWorker.prototype as unknown as {
    insertPromptText(page: unknown, text: string): Promise<void>;
  }).insertPromptText;

  await insertPromptText.call({
    waitForPromptChunkAttached: async (_page: unknown, expected: string) => {
      expect(attached).toBe(expected);
    },
    reanchorPromptCaret: async () => { caret = attached.length; },
  }, page, prompt);

  expect(nativeEditSizes.length).toBeGreaterThan(1);
  expect(Math.max(...nativeEditSizes)).toBe(CHATGPT_PROMPT_INSERT_CHUNK_CHARS);
  expect(attached).toBe(prompt);
});

test("the real compaction envelope survives simulated caret drift at every bounded edit boundary", async () => {
  const compact: CodexParsedRequest = {
    modelId: CHATGPT_WEB_MODEL_ID,
    context: {
      systemPrompt: [],
      messages: [
        { role: "developer", content: `oldest-static-${"a".repeat(10_000)}`, timestamp: 1 },
        { role: "developer", content: `newer-static-${"b".repeat(10_000)}`, timestamp: 2 },
        { role: "user", content: `real-task-${"c".repeat(100_000)}`, timestamp: 3 },
        { role: "assistant", content: [{ type: "text", text: "verified-progress" }], timestamp: 4 },
        { role: "user", content: "checkpoint-now", timestamp: 5 },
      ],
    },
    stream: true,
    options: { reasoning: "high" },
    _compactionRequest: true,
  };
  const compiled = compileChatGptWebPrompt(
    compact,
    { localToolsEnabled: false, solAvailable: true, proAvailable: true },
  );
  expect(compiled.text.length).toBeGreaterThan(CHATGPT_PROMPT_INSERT_CHUNK_CHARS);

  let attached = "";
  let caret = 0;
  let simulatedDrifts = 0;
  let nativeEdits = 0;
  const page = {
    keyboard: {
      insertText: async (value: string) => {
        nativeEdits += 1;
        attached = `${attached.slice(0, caret)}${value}${attached.slice(caret)}`;
        caret += value.length;
      },
    },
  };
  const insertPromptText = (ChatGptBrowserWorker.prototype as unknown as {
    insertPromptText(page: unknown, text: string): Promise<void>;
  }).insertPromptText;

  await insertPromptText.call({
    waitForPromptChunkAttached: async (_page: unknown, expected: string) => {
      expect(attached).toBe(expected);
      caret = Math.max(0, attached.length - 16);
      simulatedDrifts += 1;
    },
    reanchorPromptCaret: async () => { caret = attached.length; },
  }, page, compiled.text);

  expect(simulatedDrifts).toBe(nativeEdits);
  expect(attached).toBe(compiled.text);
});

test("prompt chunks never split a UTF-16 surrogate pair", async () => {
  const prompt = `${"x".repeat(CHATGPT_PROMPT_INSERT_CHUNK_CHARS - 1)}😀tail`;
  const inserted: string[] = [];
  const page = {
    keyboard: {
      insertText: async (value: string) => { inserted.push(value); },
    },
  };
  const insertPromptText = (ChatGptBrowserWorker.prototype as unknown as {
    insertPromptText(page: unknown, text: string): Promise<void>;
  }).insertPromptText;

  await insertPromptText.call({
    waitForPromptChunkAttached: async () => {},
    reanchorPromptCaret: async () => {},
  }, page, prompt);

  expect(inserted.join("")).toBe(prompt);
  expect(inserted[0]?.length).toBe(CHATGPT_PROMPT_INSERT_CHUNK_CHARS - 1);
  expect(inserted[1]?.startsWith("😀")).toBeTrue();
});

test("prompt insertion stops after its stage is aborted before another native edit", async () => {
  const controller = new AbortController();
  const inserted: string[] = [];
  const page = {
    keyboard: {
      insertText: async (value: string) => {
        inserted.push(value);
        controller.abort();
      },
    },
  };
  const insertPromptText = (ChatGptBrowserWorker.prototype as unknown as {
    insertPromptText(page: unknown, text: string, abortSignal?: AbortSignal): Promise<void>;
  }).insertPromptText;

  await expect(insertPromptText.call({
    waitForPromptChunkAttached: async () => {},
    reanchorPromptCaret: async () => {},
  }, page, "x".repeat(CHATGPT_PROMPT_INSERT_CHUNK_CHARS * 2 + 1), controller.signal))
    .rejects.toThrow("aborted");
  expect(inserted).toHaveLength(1);
});

test("caret re-anchor fails closed when the live composer cannot be anchored", async () => {
  const reanchorPromptCaret = (ChatGptBrowserWorker.prototype as unknown as {
    reanchorPromptCaret(page: unknown): Promise<void>;
  }).reanchorPromptCaret;
  let evaluateOptions: unknown;
  const composer = {
    focus: async () => {},
    evaluate: async (_fn: unknown, _arg: unknown, options: unknown) => {
      evaluateOptions = options;
      return false;
    },
  };

  await expect(reanchorPromptCaret.call({
    activeComposer: async () => composer,
  }, {})).rejects.toThrow("could not re-anchor the prompt caret");
  expect(evaluateOptions).toEqual({ timeout: 20_000 });

  const workerSource = readFileSync(new URL("../src/adapters/chatgpt-web/browser-worker.ts", import.meta.url), "utf8");
  const reanchorSource = workerSource.slice(
    workerSource.indexOf("  private async reanchorPromptCaret("),
    workerSource.indexOf("  private async insertPromptText("),
  );
  expect(reanchorSource).toContain("window.getSelection()");
  expect(reanchorSource).toContain("document.createRange()");
  expect(reanchorSource).toContain("selection.addRange(range)");
  expect(reanchorSource).toContain("selection.anchorNode === targetNode");
  expect(reanchorSource).toContain("selection.anchorOffset === targetOffset");
  expect(reanchorSource).toContain('[data-id^="plugin:"][data-keyword]');
  expect(reanchorSource).toContain("[data-inline-selection-pill-cursor-target]");
});

test("connector mention rows stay scoped to the visible composer popover", () => {
  const rows = { scoped: true };
  const candidates = {
    filter: (options: { visible: boolean }) => {
      expect(options).toEqual({ visible: true });
      return rows;
    },
  };
  const page = {
    locator: (selector: string) => {
      expect(selector).toBe(
        '.popover .__menu-item[tabindex="0"], '
        + '[data-mention-section-items] button[data-list-navigation-item]',
      );
      return candidates;
    },
  };
  const connectorMentionRows = (ChatGptBrowserWorker.prototype as unknown as {
    connectorMentionRows(page: unknown): unknown;
  }).connectorMentionRows;

  expect(connectorMentionRows.call({}, page)).toBe(rows);
});

test("connector selection re-resolves the active composer after ChatGPT replaces it", async () => {
  const calls: Array<[string, string?]> = [];
  let connectorSelected = false;
  const appResult = {
    waitFor: async () => { calls.push(["waitForResult"]); },
    count: async () => 1,
    getAttribute: async (name: string) => name === "data-highlighted" ? "" : null,
  };
  const selectedConnector = {
    waitFor: async () => {
      expect(connectorSelected).toBeTrue();
      calls.push(["waitForSelectedConnector"]);
    },
    count: async () => 1,
  };
  const selectedComposer = {
    locator: (selector: string) => {
      expect(selector).toBe('[data-id^="plugin:"][data-keyword]');
      return {
        filter: (options: { hasText: string; visible: boolean }) => {
          expect(options).toEqual({ hasText: "Codex Native3", visible: true });
          return selectedConnector;
        },
      };
    },
  };
  const initialComposer = {
    fill: async (value: string) => { calls.push(["fill", value]); },
    focus: async () => { calls.push(["focus"]); },
    pressSequentially: async (value: string, options: { delay: number }) => {
      expect(options).toEqual({ delay: 25 });
      calls.push(["pressSequentially", value]);
    },
  };
  const page = {
    getByRole: personalizedTemporaryChatRole,
    getByText: (text: string, options: { exact: boolean }) => {
      expect(text).toBe("Codex Native3");
      expect(options).toEqual({ exact: true });
      return { exactConnectorLabel: true };
    },
    locator: (selector: string) => {
      if (selector.includes("__menu-item")) {
        return {
          evaluateAll: async () => [],
          filter: (options: { has: unknown }) => {
            expect(options).toEqual({ has: { exactConnectorLabel: true } });
            return appResult;
          },
        };
      }
      throw new Error(`Unexpected locator: ${selector}`);
    },
    keyboard: {
      press: async (key: string) => {
        expect(key).toBe("Enter");
        connectorSelected = true;
        calls.push(["press"]);
      },
    },
  };
  const selectConnector = (ChatGptBrowserWorker.prototype as unknown as {
    selectConnector(page: unknown): Promise<unknown>;
  }).selectConnector;

  let activeComposerCalls = 0;
  const resolved = await selectConnector.call({
    config: { appName: "Codex Native3" },
    connectorMentionRows: () => page.locator('.__menu-item[tabindex="0"]'),
    connectorIsSelected: async () => connectorSelected,
    selectedConnectorControl: () => selectedConnector,
    activeComposer: async () => {
      activeComposerCalls += 1;
      return connectorSelected ? selectedComposer : initialComposer;
    },
  }, page);

  expect(resolved).toBe(selectedComposer);
  expect(activeComposerCalls).toBe(3);
  expect(calls).toEqual([
    ["fill", ""],
    ["fill", ""],
    ["focus"],
    ["pressSequentially", "@Codex Native3"],
    ["waitForResult"],
    ["press"],
    ["waitForSelectedConnector"],
  ]);
});

test("connector selection moves highlight to the exact hidden-viewport row before Enter", async () => {
  const keys: string[] = [];
  let arrowCount = 0;
  let selected = false;
  const selectedConnector = { waitFor: async () => {} };
  const appResult = {
    waitFor: async () => {},
    count: async () => 1,
    getAttribute: async () => arrowCount >= 2 ? "" : null,
  };
  const menuRows = {
    evaluateAll: async () => [],
    filter: (options: { visible?: boolean }) => options.visible
      ? { count: async () => 3 }
      : appResult,
  };
  const initialComposer = { fill: async () => {}, focus: async () => {}, pressSequentially: async () => {} };
  const selectedComposer = { selected: true };
  const page = {
    getByRole: personalizedTemporaryChatRole,
    getByText: () => ({ exactConnectorLabel: true }),
    locator: () => menuRows,
    keyboard: {
      press: async (key: string) => {
        keys.push(key);
        if (key === "ArrowDown") arrowCount += 1;
        if (key === "Enter") selected = true;
      },
    },
  };
  const selectConnector = (ChatGptBrowserWorker.prototype as unknown as {
    selectConnector(page: unknown): Promise<unknown>;
  }).selectConnector;

  await expect(selectConnector.call({
    config: { appName: "Codex Native3 DEV" },
    connectorMentionRows: () => menuRows,
    connectorIsSelected: async () => selected,
    selectedConnectorControl: () => selectedConnector,
    activeComposer: async () => selected ? selectedComposer : initialComposer,
  }, page)).resolves.toBe(selectedComposer);
  expect(keys).toEqual(["ArrowDown", "ArrowDown", "Enter"]);
});

test("connector selection retriggers the complete mention after a fresh-page hydration miss", async () => {
  const calls: string[] = [];
  let menuAttempt = 0;
  let selected = false;
  const timeout = new Error("menu not hydrated");
  timeout.name = "TimeoutError";
  const selectedConnector = {
    waitFor: async () => {
      expect(selected).toBeTrue();
      calls.push("selected");
    },
    count: async () => 1,
  };
  const appResult = {
    waitFor: async () => {
      menuAttempt += 1;
      calls.push(`menu:${menuAttempt}`);
      if (menuAttempt === 1) throw timeout;
    },
    count: async () => 1,
    getAttribute: async (name: string) => name === "data-highlighted" ? "" : null,
  };
  const selectedComposer = {
    locator: () => ({ filter: () => selectedConnector }),
  };
  const initialComposer = {
    fill: async () => { calls.push("clear"); },
    focus: async () => { calls.push("focus"); },
    pressSequentially: async (value: string) => {
      expect(value).toBe("@Codex Native3");
      calls.push("type");
    },
  };
  const page = {
    getByRole: personalizedTemporaryChatRole,
    getByText: () => ({ exactConnectorLabel: true }),
    locator: (selector: string) => selector.includes("__menu-item")
      ? { filter: () => appResult, evaluateAll: async () => [] }
      : (() => { throw new Error(`Unexpected locator: ${selector}`); })(),
    keyboard: {
      press: async (key: string) => {
        expect(key).toBe("Enter");
        selected = true;
        calls.push("activate");
      },
    },
  };
  const selectConnector = (ChatGptBrowserWorker.prototype as unknown as {
    selectConnector(page: unknown): Promise<unknown>;
  }).selectConnector;

  let activeComposerCalls = 0;
  await selectConnector.call({
    config: { appName: "Codex Native3" },
    connectorMentionRows: () => ({ filter: () => appResult, evaluateAll: async () => [] }),
    connectorIsSelected: async () => selected,
    connectorMentionRowTitles: async () => [],
    selectedConnectorControl: () => selectedConnector,
    activeComposer: async () => {
      activeComposerCalls += 1;
      return selected ? selectedComposer : initialComposer;
    },
  }, page);

  expect(calls).toEqual([
    "clear",
    "clear", "focus", "type", "menu:1",
    "clear", "focus", "type", "menu:2",
    "activate", "selected",
  ]);
});

test("connector verification preserves the host-refreshed catalog evidence", async () => {
  const calls: string[] = [];
  const catalogFresh = false;
  let selected = false;
  let now = Date.now();
  const realDateNow = Date.now;
  const timeout = new Error("stale catalog");
  timeout.name = "TimeoutError";
  const selectedConnector = {
    waitFor: async () => { calls.push("selected"); },
  };
  const appResult = {
    waitFor: async () => {
      calls.push(`menu:${catalogFresh ? "fresh" : "stale"}`);
      if (!catalogFresh) {
        now += 2_501;
        throw timeout;
      }
    },
    count: async () => catalogFresh ? 1 : 0,
    getAttribute: async (name: string) => name === "data-highlighted" ? "" : null,
  };
  const visibleRows = {
    allInnerTexts: async () => catalogFresh ? ["Codex Native3"] : ["Another connector"],
  };
  const menuRows = {
    filter: (options: { has?: unknown; visible?: boolean }) => options.visible ? visibleRows : appResult,
  };
  const initialComposer = {
    fill: async () => { calls.push("clear"); },
    focus: async () => { calls.push("focus"); },
    pressSequentially: async () => { calls.push("type"); },
  };
  const selectedComposer = { selected: true };
  const page = {
    reload: async () => { calls.push("reload"); },
    getByText: () => ({ exactConnectorLabel: true }),
    locator: () => menuRows,
    keyboard: {
      press: async (key: string) => {
        expect(key).toBe("Enter");
        selected = true;
        calls.push("activate");
      },
    },
  };
  const prototype = ChatGptBrowserWorker.prototype as unknown as {
    connectorMentionFailure(menuRows: unknown, triggerAttempts: number): Promise<string>;
    connectorMentionRowTitles(menuRows: unknown): Promise<string[]>;
    selectConnector(page: unknown, capture?: unknown, refresh?: boolean): Promise<unknown>;
    verifyConnectorExclusive(): Promise<string>;
  };
  let prepared = 0;
  const fixture = {
    config: { appName: "Codex Native3" },
    ensurePage: async () => page,
    prepareTemporaryChatSurface: async () => {
      prepared += 1;
      calls.push(`prepare:${prepared}`);
    },
    activeComposer: async () => selected ? selectedComposer : initialComposer,
    connectorMentionRows: () => menuRows,
    connectorIsSelected: async () => selected,
    connectorMentionFailure: prototype.connectorMentionFailure,
    connectorMentionRowTitles: prototype.connectorMentionRowTitles,
    selectedConnectorControl: () => selectedConnector,
    selectConnector: prototype.selectConnector,
  };

  Date.now = () => now;
  try {
    await expect(prototype.verifyConnectorExclusive.call(fixture)).rejects.toThrow(
      'connector menu opened but exposed no row named "Codex Native3"',
    );
    expect(prepared).toBe(1);
    expect(calls.filter(call => call === "reload")).toEqual([]);
    expect(calls.filter(call => call === "menu:stale")).toHaveLength(8);
    expect(calls).not.toContain("menu:fresh");
  } finally {
    Date.now = realDateNow;
  }
});

test("production connector diagnostics distinguish an existing DEV connector", async () => {
  const connectorMentionFailure = (ChatGptBrowserWorker.prototype as unknown as {
    connectorMentionFailure(menuRows: unknown, attempts: number): Promise<string>;
  }).connectorMentionFailure;
  const message = await connectorMentionFailure.call({
    config: { appName: CHATGPT_CONNECTOR_NAME },
    connectorMentionRowTitles: async () => [DEV_CHATGPT_CONNECTOR_NAME],
  }, {}, 1);

  expect(message).toContain(`isolated DEV connector ${JSON.stringify(DEV_CHATGPT_CONNECTOR_NAME)}`);
  expect(message).toContain(`separate connector named ${JSON.stringify(CHATGPT_CONNECTOR_NAME)}`);
});

test("connector catalog refresh stays fail-closed for absent, legacy, and exact menu evidence", async () => {
  const selectConnector = (ChatGptBrowserWorker.prototype as unknown as {
    selectConnector(page: unknown, capture?: unknown, refresh?: boolean): Promise<unknown>;
  }).selectConnector;
  const timeout = new Error("menu timeout");
  timeout.name = "TimeoutError";
  const realDateNow = Date.now;
  const run = async (visibleRows: string[]) => {
    let now = realDateNow();
    const page = {
      getByRole: personalizedTemporaryChatRole,
      getByText: () => ({ exactConnectorLabel: true }),
      locator: () => ({
        filter: (options: { has?: unknown; visible?: boolean }) => options.visible
          ? { allInnerTexts: async () => visibleRows }
          : {
              waitFor: async () => {
                now += 20_001;
                throw timeout;
              },
            },
      }),
    };
    Date.now = () => now;
    try {
      return await selectConnector.call({
        config: { appName: CHATGPT_CONNECTOR_NAME },
        connectorMentionRows: () => page.locator(),
        activeComposer: async () => ({
          fill: async () => {},
          focus: async () => {},
          pressSequentially: async () => {},
        }),
        connectorIsSelected: async () => false,
        connectorMentionRowTitles: async () => visibleRows,
        connectorMentionFailure: async (_rows: unknown, attempts: number) => (
          visibleRows.length === 0
            ? `menu absent after ${attempts}`
            : visibleRows.includes("Codex Native")
              ? legacyChatGptConnectorMigrationMessage("Codex Native")
              : `exact row was not visible after ${attempts}`
        ),
      }, page, undefined, true);
    } finally {
      Date.now = realDateNow;
    }
  };

  await expect(run([])).rejects.toThrow("menu absent");
  await expect(run(["Codex Native"])).rejects.toThrow("Legacy ChatGPT connector");
  await expect(run([CHATGPT_CONNECTOR_NAME])).rejects.toThrow("exact row was not visible");
});

test("tool-capable prompts use the shared Playwright connector selection before inserting context", async () => {
  const calls: Array<[string, string?]> = [];
  let selected = false;
  const selectedConnector = {
    waitFor: async () => {
      expect(selected).toBeTrue();
      calls.push(["selectedConnector"]);
    },
    count: async () => 1,
  };
  const appResult = {
    waitFor: async () => { calls.push(["connectorMenu"]); },
    count: async () => 1,
    getAttribute: async (name: string) => name === "data-highlighted" ? "" : null,
  };
  const selectedComposer = {
    focus: async () => { calls.push(["selectedFocus"]); },
    locator: () => ({ filter: () => selectedConnector }),
  };
  const initialComposer = {
    fill: async (value: string) => { calls.push(["fill", value]); },
    focus: async () => { calls.push(["focus"]); },
    pressSequentially: async (value: string) => { calls.push(["type", value]); },
  };
  const page = {
    getByRole: personalizedTemporaryChatRole,
    getByText: () => ({ exactConnectorLabel: true }),
    locator: (selector: string) => selector.includes("__menu-item")
      ? { filter: () => appResult, evaluateAll: async () => [] }
      : (() => { throw new Error(`Unexpected locator: ${selector}`); })(),
    keyboard: {
      insertText: async (value: string) => { calls.push(["insertText", value]); },
      press: async (value: string) => {
        if (!selected) {
          expect(value).toBe("Enter");
          selected = true;
          calls.push(["selectConnector"]);
          return;
        }
        calls.push(["press", value]);
      },
    },
  };
  const attachPrompt = (ChatGptBrowserWorker.prototype as unknown as {
    attachPrompt(page: unknown, prompt: string, localTools: boolean): Promise<void>;
  }).attachPrompt;
  const selectConnector = (ChatGptBrowserWorker.prototype as unknown as {
    selectConnector(page: unknown): Promise<unknown>;
  }).selectConnector;
  const insertPromptText = (ChatGptBrowserWorker.prototype as unknown as {
    insertPromptText(page: unknown, text: string): Promise<void>;
  }).insertPromptText;

  let activeComposerCalls = 0;
  await attachPrompt.call({
    config: { appName: "Codex Native3" },
    connectorMentionRows: () => ({ filter: () => appResult, evaluateAll: async () => [] }),
    selectConnector,
    insertPromptText,
    connectorIsSelected: async () => selected,
    selectedConnectorControl: () => selectedConnector,
    activeComposer: async () => {
      activeComposerCalls += 1;
      return selected ? selectedComposer : initialComposer;
    },
    waitForPromptChunkAttached: async () => {},
    reanchorPromptCaret: async () => { calls.push(["reanchor"]); },
    assertPromptAttached: async () => { calls.push(["assertPrompt"]); },
  }, page, "context", true);

  expect(calls).toEqual([
    ["fill", ""],
    ["fill", ""],
    ["focus"],
    ["type", "@Codex Native3"],
    ["connectorMenu"],
    ["selectConnector"],
    ["selectedConnector"],
    ["selectedFocus"],
    ["press", CHATGPT_COMPOSER_DOCUMENT_END_KEY],
    ["insertText", " context"],
    ["assertPrompt"],
  ]);
});

test("image attachment readiness uses exact file tiles and not localized remove-button text", async () => {
  const imageUrl = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  const calls: Array<[string, string?]> = [];
  const send = {
    isEnabled: async () => {
      calls.push(["sendEnabled"]);
      return true;
    },
  };
  const composerForm = {
    getByRole: (role: string, options: { name: string; exact: boolean }) => {
      if (role === "button") {
        expect(options).toEqual({ name: "Send", exact: true });
        return send;
      }
      expect(role).toBe("group");
      expect(options).toEqual({ name: "codex-input-image-1.png", exact: true });
      return {
        waitFor: async (state: { state: string; timeout: number }) => {
          expect(state).toEqual({ state: "visible", timeout: 60_000 });
          calls.push(["fileTile", options.name]);
        },
      };
    },
    getByTestId: (testId: string) => {
      expect(testId).toBe("send-button");
      return { or: () => send };
    },
    locator: () => ({
      first: () => ({ waitFor: () => new Promise<never>(() => {}) }),
    }),
  };
  const composer = {
    locator: (selector: string) => {
      expect(selector).toBe("xpath=ancestor::*[self::form or self::fieldset][1]");
      return composerForm;
    },
  };
  const input = {
    setInputFiles: async (files: Array<{ name: string }>) => {
      calls.push(["setFiles", files.map(file => file.name).join(",")]);
    },
  };
  const page = {
    locator: (selector: string) => {
      if (selector === 'input[type="file"]') {
        return {
          evaluateAll: async () => [{
            accept: "image/*", multiple: true, id: null, name: null,
            testId: "upload-photos-input", dataAttributes: ["data-testid"],
          }],
          nth: (index: number) => {
            expect(index).toBe(0);
            return input;
          },
        };
      }
      if (selector === '[role="alert"]') {
        return { allInnerTexts: async () => [] };
      }
      return { last: () => composer };
    },
  };
  const attachFiles = (ChatGptBrowserWorker.prototype as unknown as {
    attachFiles(page: unknown, files: Array<{ name: string; mimeType: string; buffer: Buffer }>): Promise<void>;
  }).attachFiles;

  await attachFiles.call({ activeComposer: async () => composer }, page, [{
    name: "codex-input-image-1.png",
    mimeType: "image/png",
    buffer: Buffer.from(imageUrl.slice(imageUrl.indexOf(",") + 1), "base64"),
  }]);

  expect(calls).toEqual([
    ["setFiles", "codex-input-image-1.png"],
    ["fileTile", "codex-input-image-1.png"],
    ["sendEnabled"],
  ]);
});

test("file input resolution falls back to accept/multiple scoring without the upload testid", async () => {
  const candidates = [
    { accept: ".pdf,.docx", multiple: false, id: "docs", name: null, testId: null, dataAttributes: [] },
    { accept: null, multiple: false, id: null, name: null, testId: null, dataAttributes: [] },
    { accept: "image/*", multiple: true, id: null, name: null, testId: null, dataAttributes: ["data-composer-file-input"] },
    { accept: "audio/*", multiple: true, id: null, name: null, testId: null, dataAttributes: [] },
  ];
  const files = [{ mimeType: "image/png" }, { mimeType: "image/jpeg" }];
  expect(scoreChatGptFileInput(candidates[3]!, files)).toBe(-1);
  expect(scoreChatGptFileInput(candidates[2]!, files))
    .toBeGreaterThan(scoreChatGptFileInput(candidates[1]!, files));
  let chosen = -1;
  const page = {
    locator: (selector: string) => {
      expect(selector).toBe('input[type="file"]');
      return {
        evaluateAll: async () => candidates,
        nth: (index: number) => { chosen = index; return { index }; },
      };
    },
  };
  const container = {
    getByRole: () => ({ first: () => ({ click: async () => { throw new Error("menu must not open"); } }) }),
  };
  await resolveChatGptFileInput(page as never, container as never, files);
  expect(chosen).toBe(2);
});

test("effort selection uses structural menu and slider indices instead of localized labels", () => {
  const workerSource = readFileSync(new URL("../src/adapters/chatgpt-web/browser-worker.ts", import.meta.url), "utf8");
  const sessionSource = readFileSync(new URL("../src/chatgpt-session.ts", import.meta.url), "utf8");
  expect(workerSource).toContain("mode.uiEffortIndex");
  expect(workerSource).toContain("CHATGPT_EFFORT_MENU_SELECTOR");
  expect(workerSource).toContain("CHATGPT_EFFORT_ITEM_SELECTOR");
  expect(workerSource).toContain('timeout: 70_000');
  expect(sessionSource).toContain('[role="menu"]:has([role="menuitemradio"], [data-model-reasoning-effort-slider])');
  expect(sessionSource).toContain('[role="group"]:has([role="menuitemradio"], [data-model-reasoning-effort-slider])');
  expect(sessionSource).toContain('[role="menuitemradio"]');
  expect(sessionSource).toContain('[data-model-reasoning-effort-slider] [role="slider"]');
  expect(sessionSource).not.toContain(":popover-open");
  expect(sessionSource).not.toContain("data-radix-collection-item");
  expect(workerSource).toContain('getAttribute("aria-checked")');
  expect(workerSource).toContain('getAttribute("aria-expanded")');
  expect(workerSource).toContain('getAttribute("aria-valuenow")');
  expect(workerSource).toContain("sliderControl.press(key)");
  expect(workerSource).not.toContain("currentLabel === targetLabel");
  expect(workerSource).not.toContain("chatGptEffortLabelsMatch");
  expect(workerSource).not.toMatch(/getByRole\("button", \{\s*name: "(?:Instant|Medium|High|Extra High|Pro)"/);
});

test("effort slider ARIA state fails closed on malformed and unsupported ranges", () => {
  expect(parseChatGptEffortSliderState("0", "4", "3")).toEqual({ min: 0, max: 4, value: 3 });
  for (const attributes of [
    [null, "4", "3"],
    ["", "4", "3"],
    ["0", "4", null],
    ["0", "4", "9"],
    ["0", "5", "3"],
    ["9007199254740992", "9007199254740993", "9007199254740992"],
  ] as const) {
    expect(parseChatGptEffortSliderState(attributes[0], attributes[1], attributes[2])).toBeUndefined();
  }
});

test("Luna-only browser turns verify selector absence instead of opening an effort menu", async () => {
  const checkpoints: string[] = [];
  const hiddenDialog = {
    filter() { return this; },
    last() { return this; },
    count: async () => 0,
    isVisible: async () => false,
  };
  const visibleControls = { count: async () => 0 };
  const composerForm = {
    locator: () => ({ filter: () => visibleControls }),
    getByRole: () => ({ filter: () => ({ count: async () => 0 }) }),
  };
  const composer = { locator: () => composerForm };
  const selectModelAndEffort = (ChatGptBrowserWorker.prototype as unknown as {
    selectModelAndEffort(
      page: unknown,
      modelId: string,
      reasoning: string,
      capabilities: { localToolsEnabled: boolean; solAvailable: boolean; proAvailable: boolean },
      captureDiagnostic: (checkpoint: string) => Promise<void>,
    ): Promise<{ displayLabel: string; uiEffortIndex: number | null }>;
  }).selectModelAndEffort;

  const mode = await selectModelAndEffort.call({
    activeComposer: async () => composer,
  }, {
    locator: () => hiddenDialog,
  }, "gpt-5.6-luna", "low", {
    localToolsEnabled: true,
    solAvailable: false,
    proAvailable: false,
  }, async checkpoint => { checkpoints.push(checkpoint); });

  expect(mode).toMatchObject({ displayLabel: "Luna", uiEffortIndex: null });
  expect(checkpoints).toEqual(["luna-default-confirmed"]);
});

test("Think mode follows semantic pressed state and normal Luna clears it", async () => {
  let pressed = false;
  let clicks = 0;
  const control = {
    getAttribute: async () => pressed ? "true" : "false",
    click: async () => { clicks += 1; pressed = !pressed; },
  };
  const controls = { count: async () => 1, first: () => control };
  const composerForm = {
    getByRole: (role: string, options: { name: string; exact: boolean }) => {
      expect([role, options]).toEqual(["button", { name: "Think", exact: true }]);
      return { filter: () => controls };
    },
  };
  const checkpoints: string[] = [];
  await setChatGptThinkMode(composerForm as never, true, async checkpoint => { checkpoints.push(checkpoint); });
  expect(pressed).toBeTrue();
  expect(clicks).toBe(1);
  await setChatGptThinkMode(composerForm as never, true);
  expect(clicks).toBe(1);
  await setChatGptThinkMode(composerForm as never, false, async checkpoint => { checkpoints.push(checkpoint); });
  expect(pressed).toBeFalse();
  expect(clicks).toBe(2);
  expect(checkpoints).toEqual(["think-enabled", "think-disabled"]);
});

test("Think mode fails soft when Luna exposes no Think control", async () => {
  const composerForm = {
    getByRole: () => ({ filter: () => ({ count: async () => 0 }) }),
  };
  // Fail-soft (audit 2026-12-29): missing Think must not block prompt.
  await setChatGptThinkMode(composerForm as never, true);
});

test("Think falls back to the model selector menu at narrow widths", async () => {
  let checked = "false";
  let selectorClicks = 0;
  let itemClicks = 0;
  let escapes = 0;
  const item = {
    getAttribute: async (name: string) => name === "aria-checked" ? checked : null,
    click: async () => { itemClicks += 1; checked = checked === "true" ? "false" : "true"; },
  };
  const page = {
    getByRole: (role: string) => ({
      filter: () => role === "menuitemcheckbox"
        ? { count: async () => 1, first: () => item }
        : { count: async () => 0, first: () => item },
    }),
    keyboard: { press: async () => { escapes += 1; } },
  };
  const container = {
    page: () => page,
    getByRole: (_role: string, options: { name: unknown }) => ({
      filter: () => String(options.name).includes("Select ChatGPT model") || options.name instanceof RegExp
        ? { count: async () => 1, first: () => ({ click: async () => { selectorClicks += 1; } }) }
        : { count: async () => 0, first: () => item },
    }),
  };
  const checkpoints: string[] = [];
  await setChatGptThinkMode(container as never, true, async checkpoint => { checkpoints.push(checkpoint); });
  expect(checked).toBe("true");
  expect(selectorClicks).toBe(1);
  expect(itemClicks).toBe(1);
  expect(escapes).toBe(1);
  expect(checkpoints).toEqual(["think-enabled"]);
});

test("Think model-picker menu trigger selects Think/Instant entries", async () => {
  const makePicker = (initialLabel: string, labels: string[]) => {
    const state = {
      label: initialLabel,
      open: false,
      checked: Object.fromEntries(labels.map(label => [label, label === initialLabel])),
      itemClicks: [] as string[],
      escapes: 0,
    };
    const items = labels.map(label => ({
      innerText: async () => label,
      getAttribute: async (name: string) =>
        name === "aria-checked" ? String(state.checked[label]) : null,
      click: async () => {
        state.itemClicks.push(label);
        for (const key of Object.keys(state.checked)) state.checked[key] = key === label;
        state.label = label;
        state.open = false;
      },
    }));
    const page = {
      getByRole: (role: string) => ({
        filter: () => role === "menuitemradio" && state.open
          ? { count: async () => items.length, nth: (i: number) => items[i], first: () => items[0] }
          : { count: async () => 0, nth: () => items[0], first: () => items[0] },
      }),
      keyboard: { press: async () => { state.escapes += 1; state.open = false; } },
    };
    const trigger = {
      innerText: async () => state.label,
      getAttribute: async (name: string) =>
        name === "data-state" ? (state.open ? "open" : "closed") : null,
      evaluate: async () => true,
      click: async () => { state.open = true; },
      page: () => page,
    };
    const container = {
      page: () => page,
      getByRole: (_role: string, options: { name: unknown }) => ({
        filter: () => options.name === state.label
          ? { count: async () => 1, first: () => trigger }
          : { count: async () => 0, first: () => trigger },
      }),
    };
    return { state, container };
  };

  // Enable: picker labelled Think but entry unchecked (label not trusted).
  const enable = makePicker("Think", ["Instant", "Think"]);
  enable.state.checked = { Instant: true, Think: false };
  const checkpoints: string[] = [];
  await setChatGptThinkMode(enable.container as never, true,
    async checkpoint => { checkpoints.push(checkpoint); });
  expect(enable.state.itemClicks).toEqual(["Think"]);
  expect(enable.state.checked.Think).toBe(true);
  expect(checkpoints).toEqual(["think-enabled"]);

  // Already correct: Think entry checked, no item click.
  const already = makePicker("Think", ["Instant", "Think"]);
  await setChatGptThinkMode(already.container as never, true);
  expect(already.state.itemClicks).toEqual([]);
  expect(already.state.escapes).toBe(1);

  // Disable: picker labelled Think, select Instant.
  const disable = makePicker("Think", ["Instant", "Think"]);
  await setChatGptThinkMode(disable.container as never, false);
  expect(disable.state.itemClicks).toEqual(["Instant"]);
  expect(disable.state.label).toBe("Instant");

  // Missing Think entry: error carries menu inventory + diagnostic.
  const missing = makePicker("Think", ["Instant"]);
  const missingCheckpoints: string[] = [];
  await setChatGptThinkMode(missing.container as never, true,
    async checkpoint => { missingCheckpoints.push(checkpoint); });
  expect(missingCheckpoints).toContain("think-menu-failed");
});

test("Think picker outside the composer container is found via the model-picker scope", async () => {
  // Current shell: Think button in [data-composer-trailing-controls] /
  // [data-composer-model-picker], outside the composer's form/fieldset
  // ancestor, accessible name not exactly "Think".
  const state = { label: "Think", open: false, checked: { Instant: true, Think: false }, escapes: 0 };
  const items = ["Instant", "Think"].map(label => ({
    innerText: async () => label,
    getAttribute: async (name: string) =>
      name === "aria-checked" ? String(state.checked[label as "Instant" | "Think"]) : null,
    click: async () => {
      state.checked = { Instant: label === "Instant", Think: label === "Think" };
      state.open = false;
    },
  }));
  const trigger = {
    innerText: async () => state.label,
    getAttribute: async (name: string) =>
      name === "data-state" ? (state.open ? "open" : "closed") : null,
    evaluate: async () => true,
    click: async () => { state.open = true; },
    page: () => page,
  };
  const page = {
    locator: (selector: string) => {
      if (selector !== "[data-composer-model-picker] button") {
        // Stable-attribute picker scopes miss in this shell variant.
        return { count: async () => 0, first: () => trigger };
      }
      return {
        count: async () => 1,
        first: () => trigger,
        filter: (options: { hasText?: RegExp; visible?: boolean }) => options.hasText
          ? { filter: () => ({ count: async () => 1, first: () => trigger }) }
          : { count: async () => 1, first: () => trigger },
      };
    },
    getByRole: (role: string) => ({
      filter: () => role === "menuitemradio" && state.open
        ? { count: async () => items.length, nth: (i: number) => items[i], first: () => items[0] }
        : { count: async () => 0, nth: () => items[0], first: () => items[0] },
    }),
    keyboard: { press: async () => { state.escapes += 1; state.open = false; } },
  };
  const container = {
    page: () => page,
    getByRole: () => ({ filter: () => ({ count: async () => 0, first: () => trigger }) }),
  };
  const checkpoints: string[] = [];
  await setChatGptThinkMode(container as never, true,
    async checkpoint => { checkpoints.push(checkpoint); });
  expect(state.checked.Think).toBe(true);
  expect(checkpoints).toEqual(["think-enabled"]);
});

test("effort selection uses structural menu and slider indices instead of localized labels", () => {
  const workerSource = readFileSync(new URL("../src/adapters/chatgpt-web/browser-worker.ts", import.meta.url), "utf8");
  const sessionSource = readFileSync(new URL("../src/chatgpt-session.ts", import.meta.url), "utf8");
  expect(workerSource).toContain("mode.uiEffortIndex");
  expect(workerSource).toContain("CHATGPT_EFFORT_MENU_SELECTOR");
  expect(workerSource).toContain("CHATGPT_EFFORT_ITEM_SELECTOR");
  expect(workerSource).toContain('timeout: 70_000');
  expect(sessionSource).toContain('[role="menu"]:has([role="menuitemradio"], [data-model-reasoning-effort-slider])');
  expect(sessionSource).toContain('[role="group"]:has([role="menuitemradio"], [data-model-reasoning-effort-slider])');
  expect(sessionSource).toContain('[role="menuitemradio"]');
  expect(sessionSource).toContain('[data-model-reasoning-effort-slider] [role="slider"]');
  expect(sessionSource).not.toContain(":popover-open");
  expect(sessionSource).not.toContain("data-radix-collection-item");
  expect(workerSource).toContain('getAttribute("aria-checked")');
  expect(workerSource).toContain('getAttribute("aria-expanded")');
  expect(workerSource).toContain('getAttribute("aria-valuenow")');
  expect(workerSource).toContain("sliderControl.press(key)");
  expect(workerSource).not.toContain("currentLabel === targetLabel");
  expect(workerSource).not.toContain("chatGptEffortLabelsMatch");
  expect(workerSource).not.toMatch(/getByRole\("button", \{\s*name: "(?:Instant|Medium|High|Extra High|Pro)"/);
});

test("effort slider ARIA state fails closed on malformed and unsupported ranges", () => {
  expect(parseChatGptEffortSliderState("0", "4", "3")).toEqual({ min: 0, max: 4, value: 3 });
  for (const attributes of [
    [null, "4", "3"],
    ["", "4", "3"],
    ["0", "4", null],
    ["0", "4", "9"],
    ["0", "5", "3"],
    ["9007199254740992", "9007199254740993", "9007199254740992"],
  ] as const) {
    expect(parseChatGptEffortSliderState(attributes[0], attributes[1], attributes[2])).toBeUndefined();
  }
});

test("Luna-only browser turns verify selector absence instead of opening an effort menu", async () => {
  const checkpoints: string[] = [];
  const hiddenDialog = {
    filter() { return this; },
    last() { return this; },
    count: async () => 0,
    isVisible: async () => false,
  };
  const visibleControls = { count: async () => 0 };
  const composerForm = {
    locator: () => ({ filter: () => visibleControls }),
    getByRole: () => ({ filter: () => ({ count: async () => 0 }) }),
  };
  const composer = { locator: () => composerForm };
  const selectModelAndEffort = (ChatGptBrowserWorker.prototype as unknown as {
    selectModelAndEffort(
      page: unknown,
      modelId: string,
      reasoning: string,
      capabilities: { localToolsEnabled: boolean; solAvailable: boolean; proAvailable: boolean },
      captureDiagnostic: (checkpoint: string) => Promise<void>,
    ): Promise<{ displayLabel: string; uiEffortIndex: number | null }>;
  }).selectModelAndEffort;

  const mode = await selectModelAndEffort.call({
    activeComposer: async () => composer,
  }, {
    locator: () => hiddenDialog,
  }, "gpt-5.6-luna", "low", {
    localToolsEnabled: true,
    solAvailable: false,
    proAvailable: false,
  }, async checkpoint => { checkpoints.push(checkpoint); });

  expect(mode).toMatchObject({ displayLabel: "Luna", uiEffortIndex: null });
  expect(checkpoints).toEqual(["luna-default-confirmed"]);
});

test("effort selection handles the known ChatGPT rate-limit dialog before keyboard activation", () => {
  const workerSource = readFileSync(new URL("../src/adapters/chatgpt-web/browser-worker.ts", import.meta.url), "utf8");
  const selectionStart = workerSource.indexOf("private async selectModelAndEffort");
  const selectionEnd = workerSource.indexOf("private async activeComposer", selectionStart);
  const selectionSource = workerSource.slice(selectionStart, selectionEnd);
  const guard = selectionSource.indexOf("throwIfChatGptRateLimitDialog(page)");
  const activation = selectionSource.indexOf('currentEffort.press("Enter")');

  expect(workerSource).toContain("Too many requests");
  expect(workerSource).toContain("making requests too quickly");
  expect(guard).toBeGreaterThan(-1);
  expect(activation).toBeGreaterThan(guard);
  expect(selectionSource).not.toContain("currentEffort.click(");
  expect(selectionSource).toContain('effortChoice.press("Enter")');
  expect(selectionSource).not.toContain("effortChoice.click(");
  expect(selectionSource).not.toContain("is unavailable");
});

function dialogPage(text: string, buttonText = "Got it"): { page: Page; pressed: string[] } {
  const pressed: string[] = [];
  const createDialog = () => {
    let matches = true;
    let buttonMatches = true;
    const button = {
      last: () => button,
      isVisible: async () => matches && buttonMatches,
      press: async (key: string) => { pressed.push(key); },
    };
    const dialog = {
      filter: ({ hasText }: { hasText: string | RegExp }) => {
        matches &&= typeof hasText === "string" ? text.includes(hasText) : hasText.test(text);
        return dialog;
      },
      last: () => dialog,
      isVisible: async () => matches,
      getByRole: (_role: string, options?: { name?: string | RegExp }) => {
        const name = options?.name;
        buttonMatches = name === undefined
          || (typeof name === "string" ? buttonText === name : name.test(buttonText));
        return button;
      },
    };
    return dialog;
  };
  return {
    page: {
      locator: () => createDialog(),
      getByText: (hasText: string | RegExp) => createDialog().filter({ hasText }),
      getByTestId: () => ({
        last() { return this; },
        isVisible: async () => false,
      }),
    } as unknown as Page,
    pressed,
  };
}

test("the known ChatGPT rate-limit dialog is acknowledged and returns a structured 429", async () => {
  const fixture = dialogPage("Too many requests. You're making requests too quickly.");

  await expect(throwIfChatGptRateLimitDialog(fixture.page)).rejects.toMatchObject({
    name: "ChatGptWebAdapterError",
    status: 429,
    errorType: "rate_limit_error",
    code: "rate_limit_exceeded",
    retryable: true,
  });
  expect(fixture.pressed).toEqual(["Enter"]);
});

test("the Traditional Chinese ChatGPT rate-limit dialog is acknowledged and returns a structured 429", async () => {
  const fixture = dialogPage("太多要求。你提出要求的頻率過於頻繁。", "知道了");

  await expect(throwIfChatGptRateLimitDialog(fixture.page)).rejects.toMatchObject({
    name: "ChatGptWebAdapterError",
    status: 429,
    errorType: "rate_limit_error",
    code: "rate_limit_exceeded",
    retryable: true,
  });
  expect(fixture.pressed).toEqual(["Enter"]);
});

test("the Simplified Chinese ChatGPT rate-limit dialog is acknowledged and returns a structured 429", async () => {
  const fixture = dialogPage("太多请求。你提出请求的频率过于频繁。", "知道了");

  await expect(throwIfChatGptRateLimitDialog(fixture.page)).rejects.toMatchObject({
    name: "ChatGptWebAdapterError",
    status: 429,
    errorType: "rate_limit_error",
    code: "rate_limit_exceeded",
    retryable: true,
  });
  expect(fixture.pressed).toEqual(["Enter"]);
});

test("the Japanese ChatGPT rate-limit dialog is acknowledged and returns a structured 429", async () => {
  const fixture = dialogPage(
    "リクエストが多すぎます リクエストの頻度が高すぎます。お客様のデータを保護するため、会話へのアクセスを一時的に制限しています。 数分待ってから、もう一度お試しください。",
    "了解",
  );

  await expect(throwIfChatGptRateLimitDialog(fixture.page)).rejects.toMatchObject({
    name: "ChatGptWebAdapterError",
    status: 429,
    errorType: "rate_limit_error",
    code: "rate_limit_exceeded",
    retryable: true,
  });
  expect(fixture.pressed).toEqual(["Enter"]);
});

test("unrelated ChatGPT dialogs are left untouched", async () => {
  const fixture = dialogPage("Confirm another action");

  await throwIfChatGptRateLimitDialog(fixture.page);
  expect(fixture.pressed).toEqual([]);
});

test("the known terminal ChatGPT error alert returns a structured retryable failure", async () => {
  const fixture = dialogPage(
    "Something went wrong. If this issue persists please contact us through our help center at help.openai.com.",
  );

  await expect(throwIfChatGptTerminalErrorAlert(fixture.page)).rejects.toMatchObject({
    name: "ChatGptWebAdapterError",
    status: 502,
    errorType: "server_error",
    code: "upstream_server_error",
    retryable: true,
  });
  expect(fixture.pressed).toEqual([]);
});

test("the structural ChatGPT regenerate error control returns the same retryable terminal failure", async () => {
  const hidden = {
    last() { return this; },
    isVisible: async () => false,
  };
  const regenerate = {
    last() { return this; },
    isVisible: async () => true,
  };
  const scope = {
    getByTestId: (testId: string) => testId === "regenerate-thread-error-button" ? regenerate : hidden,
    getByText: () => hidden,
  } as unknown as Page;

  await expect(throwIfChatGptTerminalErrorAlert(scope)).rejects.toMatchObject({
    name: "ChatGptWebAdapterError",
    status: 502,
    errorType: "server_error",
    code: "upstream_server_error",
    retryable: true,
  });
});

test("Stopped thinking is an explicit current-turn upstream error", () => {
  const error = chatGptStoppedThinkingError();
  expect(error).toMatchObject({
    status: 502,
    errorType: "server_error",
    code: "chatgpt_stopped_thinking",
    retryable: false,
  });
  expect(error.message).toContain("usage limit may have been reached");

  const workerSource = readFileSync(new URL("../src/adapters/chatgpt-web/browser-worker.ts", import.meta.url), "utf8");
  expect((workerSource.match(/if \(snapshot\.stoppedThinkingVisible\) throw chatGptStoppedThinkingError\(\);/g) ?? []).length).toBe(2);
  expect(workerSource).toContain('candidate.closest("pre, code, blockquote")');
  expect(workerSource).toContain("options.stoppedThinkingLabels");
});

test("stopped-thinking terminal labels include the current Japanese and Chinese ChatGPT UI", () => {
  for (const label of ["Stopped thinking", "思考を停止しました", "已停止思考", "已中斷思考", "생각 중지됨"]) {
    expect(CHATGPT_STOPPED_THINKING_LABELS).toContain(label as never);
    expect(isChatGptStoppedThinkingLabel(`  ${label}  `)).toBeTrue();
  }
  expect(isChatGptStoppedThinkingLabel("Stopped\n thinking")).toBeTrue();
  expect(isChatGptStoppedThinkingLabel("Stop thinking")).toBeFalse();
  expect(isChatGptStoppedThinkingLabel("Thinking")).toBeFalse();

  const workerSource = readFileSync(new URL("../src/adapters/chatgpt-web/browser-worker.ts", import.meta.url), "utf8");
  expect(workerSource).toContain("options.stoppedThinkingLabels");
  expect(workerSource).toContain('querySelectorAll<HTMLElement>("[aria-label]")');
});

test("a failed subscription fetch is retryable and does not falsely invalidate ChatGPT login", async () => {
  const fixture = dialogPage(
    "Failed to load subscription: Something went wrong. If this issue persists please contact us through our help center at help.openai.com.",
  );

  await expect(throwIfChatGptSessionFailureAlert(fixture.page)).rejects.toMatchObject({
    name: "ChatGptWebAdapterError",
    status: 503,
    errorType: "server_error",
    code: "chatgpt_subscription_unavailable",
    retryable: true,
  });
});

test("a logged-out ChatGPT page is reported as an authentication failure even without an expiry alert", async () => {
  const loginLink = {
    filter() { return this; },
    first() { return this; },
    isVisible: async () => true,
  };
  const page = { locator: () => loginLink } as unknown as Page;

  await expect(throwIfChatGptLoggedOutSurface(page)).rejects.toMatchObject({
    name: "ChatGptWebAdapterError",
    status: 401,
    errorType: "authentication_error",
    code: "chatgpt_session_expired",
    retryable: false,
  });
});

test.each([
  "Your session has expired. Please log in again to continue using the app. Log in",
  "你的工作階段已過期 請重新登入以繼續使用應用程式。 登入",
  "您的会话已过期 请重新登录以继续使用该应用。 登录",
])("an expired ChatGPT session returns a non-retryable authentication failure: %s", async alertText => {
  const fixture = dialogPage(alertText);

  await expect(throwIfChatGptSessionFailureAlert(fixture.page)).rejects.toMatchObject({
    name: "ChatGptWebAdapterError",
    status: 401,
    errorType: "authentication_error",
    code: "chatgpt_session_expired",
    retryable: false,
  });
});

test("effort selection stops as soon as ChatGPT reports an expired session", async () => {
  const neverVisible = new Promise<void>(() => {});
  const effortControl = {
    filter() { return this; },
    last() { return this; },
    count: async () => 0,
    waitFor: async () => await neverVisible,
  };
  const composerForm = { locator: () => effortControl };
  const composer = { locator: () => composerForm };
  const sessionAlert = {
    filter() { return this; },
    last() { return this; },
    waitFor: async () => {},
    isVisible: async () => true,
  };
  const hiddenDialog = {
    filter() { return this; },
    last() { return this; },
    count: async () => 0,
    waitFor: async () => await neverVisible,
    isVisible: async () => false,
  };
  const selectModelAndEffort = (ChatGptBrowserWorker.prototype as unknown as {
    selectModelAndEffort(
      page: unknown,
      modelId: string,
      reasoning: string,
      capabilities: { localToolsEnabled: boolean; solAvailable: boolean; proAvailable: boolean },
    ): Promise<unknown>;
  }).selectModelAndEffort;

  const selection = selectModelAndEffort.call({
    activeComposer: async () => composer,
  }, {
    locator: (selector: string) => selector.includes('[role="alert"]') ? sessionAlert : hiddenDialog,
  }, "gpt-5.6-sol", "high", {
    localToolsEnabled: true,
    solAvailable: true,
    proAvailable: true,
  });
  const result = await Promise.race([
    selection.catch(error => error),
    new Promise(resolve => setTimeout(() => resolve("still waiting"), 100)),
  ]);

  expect(result).toMatchObject({
    name: "ChatGptWebAdapterError",
    status: 401,
    code: "chatgpt_session_expired",
    retryable: false,
  });
});

test("effort menu waiting stops when ChatGPT reports an expired session", async () => {
  const neverVisible = new Promise<void>(() => {});
  const effortControl = {
    filter() { return this; },
    last() { return this; },
    count: async () => 1,
    waitFor: async () => {},
    getAttribute: async () => "true",
  };
  const composerForm = { locator: () => effortControl };
  const composer = { locator: () => composerForm };
  const effortChoice = { waitFor: async () => await neverVisible };
  const effortChoices = { nth: () => effortChoice, count: async () => 3 };
  const effortMenu = {
    filter() { return this; },
    last() { return this; },
    isVisible: async () => true,
    locator: () => effortChoices,
  };
  const effortSlider = {
    filter() { return this; },
    last() { return this; },
    waitFor: async () => await neverVisible,
  };
  const sessionAlert = {
    filter() { return this; },
    last() { return this; },
    waitFor: async () => {},
    isVisible: async () => true,
  };
  const hiddenDialog = {
    filter() { return this; },
    last() { return this; },
    waitFor: async () => await neverVisible,
    isVisible: async () => false,
  };
  const selectModelAndEffort = (ChatGptBrowserWorker.prototype as unknown as {
    selectModelAndEffort(
      page: unknown,
      modelId: string,
      reasoning: string,
      capabilities: { localToolsEnabled: boolean; solAvailable: boolean; proAvailable: boolean },
    ): Promise<unknown>;
  }).selectModelAndEffort;

  const selection = selectModelAndEffort.call({
    activeComposer: async () => composer,
  }, {
    locator: (selector: string) => {
      if (selector.includes('[role="alert"]')) return sessionAlert;
      if (selector.includes('[role="menu"]') || selector.includes("composer-intelligence-picker-content")) return effortMenu;
      if (selector.includes("data-model-reasoning-effort-slider")) return effortSlider;
      if (selector.includes('[role="dialog"]')) return hiddenDialog;
      return effortMenu;
    },
  }, "gpt-5.6-sol", "high", {
    localToolsEnabled: true,
    solAvailable: true,
    proAvailable: true,
  });
  const result = await Promise.race([
    selection.catch(error => error),
    new Promise(resolve => setTimeout(() => resolve("still waiting"), 400)),
  ]);

  expect(result).toMatchObject({
    name: "ChatGptWebAdapterError",
    status: 401,
    code: "chatgpt_session_expired",
    retryable: false,
  });
});

test("terminal model errors are checked only after the new assistant turn is bound", () => {
  const workerSource = readFileSync(new URL("../src/adapters/chatgpt-web/browser-worker.ts", import.meta.url), "utf8");
  const submissionAcceptance = workerSource.slice(
    workerSource.indexOf("  private async waitForSubmissionAccepted("),
    workerSource.indexOf("  private async currentSubmissionEvidence("),
  );
  expect(submissionAcceptance).not.toContain("throwIfChatGptTerminalErrorAlert(");
  expect(workerSource).toContain("throwIfChatGptTerminalErrorAlert(activeResponseTurn)");
  expect(workerSource).toContain("throwIfChatGptTerminalErrorAlert(responseTurn)");
  expect(workerSource).not.toContain("throwIfChatGptTerminalErrorAlert(page)");
});

test("submission acceptance stops when its stage is aborted", async () => {
  const waitForSubmissionAccepted = (ChatGptBrowserWorker.prototype as unknown as {
    waitForSubmissionAccepted(
      page: Page,
      baseline: {
        userTurns: unknown;
        responseTurns: unknown;
        initialUserTurnCount: number;
        initialResponseTurnCount: number;
      },
      signal: AbortSignal,
    ): Promise<unknown>;
  }).waitForSubmissionAccepted;
  const controller = new AbortController();
  controller.abort();

  await expect(waitForSubmissionAccepted.call(
    {},
    {} as Page,
    { userTurns: {}, responseTurns: {}, initialUserTurnCount: 0, initialResponseTurnCount: 0 },
    controller.signal,
  )).rejects.toMatchObject({ name: "AbortError" });
});

test("unrelated ChatGPT alerts are not terminal", async () => {
  const fixture = dialogPage("Your file was uploaded successfully");

  await throwIfChatGptTerminalErrorAlert(fixture.page);
  expect(fixture.pressed).toEqual([]);
});

function toolConfirmationPage(options: {
  disappearAfterReads?: number;
  surface?: "dialog" | "card";
} = {}): {
  page: Page;
  pressed: string[];
} {
  let reads = 0;
  let visible = true;
  const pressed: string[] = [];
  const button = (name: string) => ({
    last: () => button(name),
    waitFor: async () => {},
    press: async (key: string) => {
      pressed.push(`${name}:${key}`);
      visible = false;
    },
  });
  const dialog = {
    filter: ({ hasText }: { hasText: string }) => {
      expect(hasText).toBe("Allow ChatGPT to use Codex Native?");
      return dialog;
    },
    last: () => dialog,
    isVisible: async () => {
      reads += 1;
      if (options.disappearAfterReads !== undefined && reads >= options.disappearAfterReads) visible = false;
      return visible;
    },
    getByRole: (_role: string, input: { name: string }) => button(input.name),
    waitFor: async ({ state }: { state: string }) => {
      expect(state).toBe("hidden");
      expect(visible).toBeFalse();
    },
  };
  const surfaceSelector = options.surface === "card"
    ? '[data-testid="tool-approval-card"]'
    : '[role="dialog"]';
  const hiddenDialog = {
    filter: () => hiddenDialog,
    last: () => hiddenDialog,
    isVisible: async () => false,
  };
  return {
    page: {
      locator: (selector: string) => selector.includes(surfaceSelector)
        ? dialog
        : hiddenDialog,
    } as unknown as Page,
    pressed,
  };
}

test("manual ChatGPT connector approval pauses and resumes the same browser turn", async () => {
  const fixture = toolConfirmationPage({ disappearAfterReads: 3 });

  expect(await resolveChatGptToolConfirmation(fixture.page, "Codex Native", false, undefined, 100)).toBeTrue();
  expect(fixture.pressed).toEqual([]);
});

test("an unanswered ChatGPT connector approval is denied instead of aborting the turn", async () => {
  const fixture = toolConfirmationPage();

  expect(await resolveChatGptToolConfirmation(fixture.page, "Codex Native", false, undefined, 2)).toBeTrue();
  expect(fixture.pressed).toEqual(["Deny:Enter"]);
});

test("explicit connector auto-approval still selects Allow once", async () => {
  const fixture = toolConfirmationPage();

  expect(await resolveChatGptToolConfirmation(fixture.page, "Codex Native", true)).toBeTrue();
  expect(fixture.pressed).toEqual(["Allow once:Enter"]);
});

test("auto-approval recognizes the observed non-dialog approval card", async () => {
  const fixture = toolConfirmationPage({ surface: "card" });

  expect(await resolveChatGptToolConfirmation(fixture.page, "Codex Native", true)).toBeTrue();
  expect(fixture.pressed).toEqual(["Allow once:Enter"]);
});

test("browser preflight separates model context from one-message transport limits", () => {
  const plus = { localToolsEnabled: false, solAvailable: true, proAvailable: false };
  const pro = { localToolsEnabled: false, solAvailable: true, proAvailable: true };
  const luna = { localToolsEnabled: false, solAvailable: false, proAvailable: false };

  try {
    assertChatGptWebInputWithinLimits(90_000, 81_808, "gpt-5.6-sol", "medium", plus);
    throw new Error("expected context-window preflight to fail");
  } catch (error) {
    expect(error).toMatchObject({
      name: "ChatGptWebAdapterError",
      status: 400,
      errorType: "invalid_request_error",
      code: "context_length_exceeded",
      retryable: false,
    });
    expect(String(error)).toContain("/compact");
  }

  expect(() => assertChatGptWebInputWithinLimits(40_999, 32_807, "gpt-5.6-sol", "low", plus)).not.toThrow();
  expect(() => assertChatGptWebInputWithinLimits(41_000, 32_808, "gpt-5.6-sol", "low", plus)).toThrow(
    "41,000-token context window",
  );
  expect(() => assertChatGptWebInputWithinLimits(89_999, 81_807, "gpt-5.6-sol", "medium", plus)).not.toThrow();
  expect(() => assertChatGptWebInputWithinLimits(89_999, 81_807, "gpt-5.6-sol", "high", plus)).not.toThrow();
  expect(() => assertChatGptWebInputWithinLimits(90_000, 81_808, "gpt-5.6-sol", "high", plus)).toThrow(
    "90,000-token context window",
  );
  expect(() => assertChatGptWebInputWithinLimits(100_000, 100_000, "gpt-5.6-sol", "xhigh", pro)).not.toThrow();
  expect(() => assertChatGptWebInputWithinLimits(100_000, 100_000, "gpt-5.6-sol", "max", pro)).not.toThrow();
  expect(() => assertChatGptWebInputWithinLimits(28_000, 19_808, "gpt-5.6-luna", "low", luna)).not.toThrow();
  expect(() => assertChatGptWebInputWithinLimits(28_001, 19_809, "gpt-5.6-luna", "low", luna)).toThrow(
    "ChatGPT Free browser transport budget",
  );

  expect(() => assertChatGptWebInputWithinLimits(
    1,
    1,
    "gpt-5.6-sol",
    "low",
    plus,
    211_256,
  )).not.toThrow();
  expect(() => assertChatGptWebInputWithinLimits(
    1,
    1,
    "gpt-5.6-sol",
    "low",
    plus,
    211_257,
  )).toThrow("211,256-character ChatGPT composer boundary");
  for (const effort of ["medium", "high"] as const) {
    expect(() => assertChatGptWebInputWithinLimits(
      1,
      1,
      "gpt-5.6-sol",
      effort,
      plus,
      1_048_572,
    )).not.toThrow();
    expect(() => assertChatGptWebInputWithinLimits(
      1,
      1,
      "gpt-5.6-sol",
      effort,
      plus,
      1_048_573,
    )).toThrow("1,048,572-character ChatGPT composer boundary");
  }

  expect(() => assertChatGptWebInputWithinLimits(
    111_192,
    103_000,
    "gpt-5.6-sol",
    "medium",
    pro,
    515_000,
  )).not.toThrow();
  expect(() => assertChatGptWebInputWithinLimits(
    111_193,
    103_001,
    "gpt-5.6-sol",
    "medium",
    pro,
    515_001,
  )).toThrow("103,000-token ChatGPT browser message boundary");
  expect(() => assertChatGptWebInputWithinLimits(
    112_192,
    104_000,
    "gpt-5.6-sol",
    "max",
    pro,
    520_000,
  )).not.toThrow();
  expect(() => assertChatGptWebInputWithinLimits(
    112_193,
    104_001,
    "gpt-5.6-sol",
    "max",
    pro,
    520_001,
  )).toThrow("104,000-token ChatGPT browser message boundary");
});

test("browser diagnostics redact context envelopes and capability values", () => {
  const diagnostic = redactChatGptUiDiagnostic(
    "<codex_context_json>private context</codex_context_json> turn_12345678901234567890 binding_12345678901234567890",
  );
  expect(diagnostic).not.toContain("private context");
  expect(diagnostic).not.toContain("12345678901234567890");
  expect(diagnostic).toContain("<codex_context_json>[redacted]</codex_context_json>");
});

test("browser stage diagnostics use safe bounded artifact names", () => {
  expect(browserDiagnosticCheckpoint("effort menu / before click")).toBe("effort-menu-before-click");
  expect(browserDiagnosticCheckpoint("../turn_token secret")).toBe("turn_token-secret");
  expect(browserDiagnosticCheckpoint("x".repeat(200))).toHaveLength(80);
});

test("routine browser diagnostics avoid screenshots unless full capture is requested", () => {
  expect(browserDiagnosticIncludesScreenshot("send-ready", false)).toBeFalse();
  expect(browserDiagnosticIncludesScreenshot("response-visible", false)).toBeFalse();
  expect(browserDiagnosticIncludesScreenshot("response-stalled-30s", false)).toBeTrue();
  expect(browserDiagnosticIncludesScreenshot("turn-failed", false)).toBeTrue();
  expect(browserDiagnosticIncludesScreenshot("send-ready", true)).toBeTrue();
});

test("browser diagnostics capture structural turn and effort evidence without localized labels", () => {
  const workerSource = readFileSync(new URL("../src/adapters/chatgpt-web/browser-worker.ts", import.meta.url), "utf8");
  const diagnostics = workerSource.slice(
    workerSource.indexOf("class ChatGptBrowserDiagnostics"),
    workerSource.indexOf("export function resolveBrowserConfig"),
  );
  expect(diagnostics).toContain("effortSliderSelector: CHATGPT_EFFORT_SLIDER_SELECTOR");
  expect(diagnostics).toContain("userTurnSelector: CHATGPT_USER_TURN_SELECTOR");
  expect(diagnostics).toContain("stopButtonSelector: CHATGPT_STOP_BUTTON_SELECTOR");
  expect(diagnostics).toContain("completionActionSelector: CHATGPT_COMPLETION_ACTION_SELECTOR");
  expect(diagnostics).toContain("renderedCompletionActionCount");
  expect(diagnostics).toContain("streamingStatusCount");
  expect(diagnostics).toContain("aria-valuenow");
});

test("visible DOM trace interleaves statuses and explicit intermediate commentary", () => {
  const tracker = new ChatGptVisibleTraceTracker(100);
  const initialBlocks = [
    { kind: "status", text: "Reviewed architecture documentation" },
    { kind: "commentary", text: "The implementation has a concrete state drift." },
    { kind: "answer", text: "Final answer still streaming" },
  ] as const;
  expect(tracker.observe([...initialBlocks], false, 1_000)).toEqual([]);
  expect(tracker.observe([...initialBlocks], false, 1_100)).toEqual([
    { kind: "reasoning", text: "Reviewed architecture documentation" },
    { kind: "commentary", text: "The implementation has a concrete state drift." },
  ]);
  const commentaryBlocks = [
    { kind: "status", text: "Reviewed architecture documentation" },
    { kind: "commentary", text: "The implementation has a concrete state drift." },
    { kind: "status", text: "Inspecting runtime evidence" },
    { kind: "commentary", text: "The browser DOM confirms the boundary." },
    { kind: "answer", text: "Final answer still streaming" },
  ] as const;
  expect(tracker.observe([...commentaryBlocks], false, 1_200)).toEqual([]);
  expect(tracker.observe([...commentaryBlocks], false, 1_300)).toEqual([
    { kind: "reasoning", text: "Inspecting runtime evidence" },
    { kind: "commentary", text: "The browser DOM confirms the boundary." },
  ]);
  expect(tracker.observe([
    { kind: "answer", text: "Final answer complete" },
  ], true)).toEqual([]);
});

test("visible DOM trace does not duplicate a phase after a transient DOM disappearance", () => {
  const tracker = new ChatGptVisibleTraceTracker(100);
  expect(tracker.observe([{ kind: "status", text: "Inspecting evidence" }], false, 1_000)).toEqual([]);
  expect(tracker.observe([{ kind: "status", text: "Inspecting evidence" }], false, 1_100)).toEqual([
    { kind: "reasoning", text: "Inspecting evidence" },
  ]);
  expect(tracker.observe([], false, 1_150)).toEqual([]);
  expect(tracker.observe([{ kind: "status", text: "Inspecting evidence" }], false, 1_300)).toEqual([]);
});

test("streaming commentary resumes by delta after a transient DOM disappearance", () => {
  const tracker = new ChatGptVisibleTraceTracker(0);
  expect(tracker.observe([{ kind: "commentary", text: "Checking sources" }], false, 1_000)).toEqual([
    { kind: "commentary", text: "Checking sources" },
  ]);
  expect(tracker.observe([], false, 1_010)).toEqual([]);
  expect(tracker.observe([
    { kind: "commentary", text: "Checking sources and dates" },
  ], false, 1_020)).toEqual([
    { kind: "commentary", text: " and dates", continuation: true },
  ]);
});

test("visible DOM trace emits a short-lived reasoning label on its first observation", () => {
  const tracker = new ChatGptVisibleTraceTracker(0);
  expect(tracker.observe([
    { kind: "status", text: "Binding Codex turn context" },
  ], false, 1_000)).toEqual([
    { kind: "reasoning", text: "Binding Codex turn context" },
  ]);
});

test("completed-turn evidence flushes a short-lived reasoning label immediately", () => {
  const tracker = new ChatGptVisibleTraceTracker(10_000);
  expect(tracker.observe([
    { kind: "status", text: "Reviewing ChatGPT Web Prompt and State Handling" },
  ], true, 1_000)).toEqual([
    { kind: "reasoning", text: "Reviewing ChatGPT Web Prompt and State Handling" },
  ]);
});

test("visible DOM trace emits one complete commentary paragraph before the next action", () => {
  const tracker = new ChatGptVisibleTraceTracker(100);
  const initial = [
    { kind: "commentary", text: "I’m reading", complete: false },
  ] as const;
  expect(tracker.observe([...initial], false, 1_000)).toEqual([]);
  const expanded = [
    { kind: "commentary", text: "I’m reading the repository’s mandatory architecture", complete: false },
  ] as const;
  expect(tracker.observe([...expanded], false, 1_150)).toEqual([]);
  const completed = [
    { kind: "commentary", text: "I’m reading the repository’s mandatory architecture", complete: true },
    { kind: "status", text: "Read context file contents" },
  ] as const;
  expect(tracker.observe([...completed], false, 1_250)).toEqual([
    { kind: "commentary", text: "I’m reading the repository’s mandatory architecture" },
  ]);
  expect(tracker.observe([...completed], false, 1_350)).toEqual([
    { kind: "reasoning", text: "Read context file contents" },
  ]);
  expect(tracker.observe([...completed], false, 1_450)).toEqual([]);
});

test("response DOM separates streaming commentary from the final Markdown answer", () => {
  const workerSource = readFileSync(new URL("../src/adapters/chatgpt-web/browser-worker.ts", import.meta.url), "utf8");
  expect(workerSource).toContain('const allMarkdownRoots = [...root.querySelectorAll<HTMLElement>(".markdown, [data-markdown-text-style]")]');
  expect(workerSource).toContain("const commentaryRoots = allMarkdownRoots.filter");
  expect(workerSource).toContain('candidate.closest("[data-streaming-response-status]") !== null');
  expect(workerSource).toContain("const streamingStatusContainers = [...root.querySelectorAll<HTMLElement>");
  expect(workerSource).toContain("candidate.compareDocumentPosition(status) & Node.DOCUMENT_POSITION_FOLLOWING");
  expect(workerSource).toContain("const renderedRoots = allMarkdownRoots.filter");
  expect(workerSource).toContain("!commentaryRoots.includes(candidate)");
  expect(workerSource).toContain('fullHtml: renderedRoots.map(candidate => candidate.innerHTML).join("")');
  expect(workerSource).toContain("const markdownSegments = renderedRoots.flatMap");
  expect(workerSource).toContain('key: `${rootIndex}:${childIndex}:${tag}:${itemIndex}`');
  expect(workerSource).toContain("streamable: childIsComplete || itemIndex < listItems.length - 1");
  expect(workerSource).toContain("!mode.localTools");
  expect(workerSource).toContain("markdownBuffer.observe(");
  expect(workerSource).not.toContain("stableHtml:");
  expect(workerSource).not.toContain("observeStableHtml");
  expect(workerSource).toContain("const overlapsRenderedAnswer = (candidate: HTMLElement)");
  expect(workerSource).toContain("const statusSemantic = (candidate: HTMLElement)");
  expect(workerSource).toContain('candidate.closest<HTMLElement>("button") ?? candidate');
  expect(workerSource).toContain('candidate.querySelectorAll<HTMLElement>(".sr-only")');
  expect(workerSource).not.toContain("const adjacentCommentary");
  expect(workerSource).toContain('candidate.closest<HTMLElement>("[data-item-anchor]")');
  expect(workerSource).toContain("const traceByKey = new Map<string, ChatGptVisibleTraceBlock>()");
  expect(workerSource).toContain('block.kind === "commentary" ? { complete: index < blocks.length - 1 }');
  expect(workerSource).toContain('uiControl: candidate.matches("button")');
  expect(workerSource).toContain("!overlapsRenderedAnswer(semantic)");
  expect(workerSource).toContain("!overlapsRenderedAnswer(container)");
  expect(workerSource).not.toContain('fullHtml: rendered?.innerHTML ?? ""');
});

test("visible DOM trace keeps a complete action phrase instead of a nested count", () => {
  expect(new ChatGptVisibleTraceTracker(0).observe([
    { kind: "status", text: "Searched\n5\nsites" },
  ], false)).toEqual([
    { kind: "reasoning", text: "Searched 5 sites" },
  ]);
});

test("visible DOM trace waits out animated Pro fragments and appends genuine growth", () => {
  const tracker = new ChatGptVisibleTraceTracker(100);
  expect(tracker.observe([{ kind: "status", text: "I" }], false, 1_000)).toEqual([]);
  expect(tracker.observe([{ kind: "status", text: "I’m" }], false, 1_025)).toEqual([]);
  expect(tracker.observe([{ kind: "status", text: "’m seeking" }], false, 1_050)).toEqual([]);
  expect(tracker.observe([{ kind: "status", text: "a concrete stack" }], false, 1_075)).toEqual([]);
  expect(tracker.observe([
    { kind: "status", text: "I’m seeking a concrete stack to automate dump.cs → RVA → Ghidra → rewrite → Unity" },
  ], false, 1_100)).toEqual([]);
  expect(tracker.observe([
    { kind: "status", text: "I’m seeking a concrete stack to automate dump.cs → RVA → Ghidra → rewrite → Unity" },
  ], false, 1_200)).toEqual([{
    kind: "reasoning",
    text: "I’m seeking a concrete stack to automate dump.cs → RVA → Ghidra → rewrite → Unity",
  }]);

  expect(tracker.observe([
    { kind: "status", text: "I’m seeking a concrete stack to automate dump.cs → RVA → Ghidra → rewrite → Unity, including validation" },
  ], false, 1_250)).toEqual([]);
  expect(tracker.observe([
    { kind: "status", text: "I’m seeking a concrete stack to automate dump.cs → RVA → Ghidra → rewrite → Unity, including validation" },
  ], false, 1_350)).toEqual([{
    kind: "reasoning",
    text: ", including validation",
    continuation: true,
  }]);
});

test("visible DOM trace suppresses generic Thinking labels Codex already renders", () => {
  const tracker = new ChatGptVisibleTraceTracker(0);
  for (const text of ["Thinking", "Thinking…", "Thinking...", "Thinking Thinking"]) {
    expect(tracker.observe([{ kind: "status", text }], false)).toEqual([]);
    expect(tracker.observe([{ kind: "commentary", text }], false)).toEqual([]);
  }
  expect(isGenericThinkingStatus("Thinking about the parser")).toBe(false);
  expect(tracker.observe([{ kind: "status", text: "Thinking about the parser" }], false)).toEqual([
    { kind: "reasoning", text: "Thinking about the parser" },
  ]);
});

test("visible DOM trace dedupes identical consecutive statuses across slots and kinds", () => {
  const tracker = new ChatGptVisibleTraceTracker(0);
  expect(tracker.observe([
    { kind: "status", text: "Executing command" },
    { kind: "status", text: "Executing command" },
    { kind: "commentary", text: "Executing command" },
  ], false)).toEqual([{ kind: "reasoning", text: "Executing command" }]);
  expect(tracker.observe([{ kind: "status", text: "Reading output" }], false)).toEqual([
    { kind: "reasoning", text: "Reading output" },
  ]);
  // A repeat after different content is a new status, not a duplicate.
  expect(tracker.observe([{ kind: "status", text: "Executing command" }], false)).toEqual([
    { kind: "reasoning", text: "Executing command" },
  ]);
});

test("visible DOM trace collapses a status phrase repeated within one line", () => {
  expect(collapseRepeatedStatusPhrase("Executing command Executing command")).toBe("Executing command");
  expect(collapseRepeatedStatusPhrase("Reading file Reading file")).toBe("Reading file");
  expect(collapseRepeatedStatusPhrase("Executing command now")).toBe("Executing command now");
  const tracker = new ChatGptVisibleTraceTracker(0);
  expect(tracker.observe([{ kind: "status", text: "Executing command Executing command" }], false)).toEqual([
    { kind: "reasoning", text: "Executing command" },
  ]);
});

test("trace parsing excludes the Answer now UI control", () => {
  expect(isChatGptTraceControl({ kind: "status", text: "Answer now" })).toBe(true);
  expect(isChatGptTraceControl({ kind: "status", text: "Thinking" })).toBe(true);
  expect(isChatGptTraceControl({ kind: "status", text: "Switch model", uiControl: true })).toBe(true);
  expect(isChatGptTraceControl({ kind: "status", text: "More actions", uiControl: true })).toBe(true);
  expect(isChatGptTraceControl({ kind: "status", text: "Inspecting models", uiControl: false })).toBe(false);
  expect(isChatGptTraceControl({ kind: "status", text: "Reviewing repository invariants" })).toBe(false);
  expect(isChatGptTraceControl({ kind: "answer", text: "Answer now" })).toBe(false);
});

test("trace parsing removes an Answer now control appended to live reasoning", () => {
  expect(stripChatGptTraceControlSuffix({
    kind: "status",
    text: "Pro thinking\nAnswer now",
  })).toEqual({
    kind: "status",
    text: "Pro thinking",
  });
  expect(stripChatGptTraceControlSuffix({
    kind: "status",
    text: "Answer now",
  })).toEqual({
    kind: "status",
    text: "",
  });
  expect(stripChatGptTraceControlSuffix({
    kind: "answer",
    text: "Tell the user to select Answer now",
  })).toEqual({
    kind: "answer",
    text: "Tell the user to select Answer now",
  });
});

test("browser DOM health fails closed on a vanished or empty ChatGPT response", () => {
  const missing = new ChatGptTurnDomHealthTracker(1_000, 500);
  const absent = {
    responsePresent: false,
    running: true,
    currentText: "",
    completionActionVisible: false,
  };
  expect(missing.update(absent, 1_000)).toBeUndefined();
  expect(missing.update(absent, 2_000)).toContain("did not create a response DOM");

  const empty = new ChatGptTurnDomHealthTracker(1_000, 500);
  const terminal = {
    ...absent,
    responsePresent: true,
    running: false,
    completionActionVisible: true,
  };
  expect(empty.update(terminal, 1_000)).toBeUndefined();
  expect(empty.update(terminal, 1_500)).toContain("completed without a final answer");

  const missingCompletionAction = new ChatGptTurnDomHealthTracker(1_000, 500, 750);
  const completedWithoutMarker = {
    ...terminal,
    currentText: "complete answer",
    completionActionVisible: false,
  };
  expect(missingCompletionAction.update(completedWithoutMarker, 1_000)).toBeUndefined();
  expect(missingCompletionAction.update(completedWithoutMarker, 1_749)).toBeUndefined();
  expect(missingCompletionAction.update(completedWithoutMarker, 1_750)).toContain("DOM may have changed");
});

test("stalled-turn diagnostics record DOM metrics without response or overlay content", () => {
  const workerSource = readFileSync(new URL("../src/adapters/chatgpt-web/browser-worker.ts", import.meta.url), "utf8");
  const start = workerSource.indexOf("private async stalledTurnDiagnostic");
  const end = workerSource.indexOf("private async runExclusive", start);
  const diagnosticSource = workerSource.slice(start, end);
  expect(diagnosticSource).toContain("textChars:");
  expect(diagnosticSource).toContain("htmlChars:");
  expect(diagnosticSource).not.toMatch(/\btext:\s*(?:root|candidate)\.innerText/);
  expect(diagnosticSource).not.toMatch(/\bariaLabel:\s*candidate\.getAttribute/);
});

test("browser completion requires ChatGPT's response-scoped copy action", () => {
  const workerSource = readFileSync(new URL("../src/adapters/chatgpt-web/browser-worker.ts", import.meta.url), "utf8");
  const sessionSource = readFileSync(new URL("../src/chatgpt-session.ts", import.meta.url), "utf8");
  expect(sessionSource).toContain('button[data-testid="copy-turn-action-button"]');
  expect(workerSource).toContain("CHATGPT_COMPLETION_ACTION_SELECTOR");
  expect(workerSource).not.toContain('root.querySelectorAll<HTMLElement>("button")');
});

test("browser send accepts only conclusive ChatGPT submission evidence", () => {
  const idle = {
    initialUserTurnCount: 1,
    userTurnCount: 1,
    initialAssistantTurnCount: 2,
    assistantTurnCount: 2,
    generationRunning: false,
  };
  expect(chatGptSubmissionEvidence(idle)).toBeUndefined();
  expect(chatGptSubmissionEvidence({ ...idle, userTurnCount: 2 })).toBe("user_turn");
  expect(chatGptSubmissionEvidence({ ...idle, assistantTurnCount: 3 })).toBe("assistant_turn");
  expect(chatGptSubmissionEvidence({ ...idle, generationRunning: true })).toBe("generation_running");
});

test("visible reasoning keeps the browser turn healthy before final assistant markdown exists", () => {
  const health = new ChatGptTurnDomHealthTracker(1_000, 500);
  const reasoning = {
    responsePresent: true,
    running: false,
    currentText: "",
    completionActionVisible: false,
  };
  expect(health.update(reasoning, 1_000)).toBeUndefined();
  expect(health.update(reasoning, 10_000)).toBeUndefined();
});

test("Think picker waits out pending/inert, found by stable attrs, verifies selected effort", async () => {
  // Observed 2026-12-29: button text "Think", aria-label "Select ChatGPT
  // model", data-selected-reasoning-effort="none", ancestor
  // in-data-[model-picker-pending=true]:[interactivity:inert]; exact-text
  // lookup missed and clicks timed out while pending.
  let pendingPolls = 0;
  const state = { open: false, effort: "none", checked: { Instant: true, Think: false } };
  const items = ["Instant", "Think"].map(label => ({
    innerText: async () => label,
    getAttribute: async (name: string) =>
      name === "aria-checked" ? String(state.checked[label as "Instant" | "Think"]) : null,
    click: async () => {
      state.checked = { Instant: label === "Instant", Think: label === "Think" };
      state.effort = label === "Think" ? "medium" : "none";
      state.open = false;
    },
  }));
  const trigger = {
    innerText: async () => "Think",
    getAttribute: async (name: string) => name === "data-state"
      ? (state.open ? "open" : "closed")
      : name === "data-selected-reasoning-effort" ? state.effort
      : name === "aria-label" ? "Select ChatGPT model" : null,
    evaluate: async () => {
      pendingPolls += 1;
      const pending = pendingPolls <= 3;
      return {
        pending, inert: pending, disabled: false,
        selectedEffort: state.effort, ariaLabel: "Select ChatGPT model",
        text: "Think", dataState: state.open ? "open" : "closed",
      };
    },
    click: async () => {
      if (pendingPolls <= 3) throw new Error("click while pending/inert");
      state.open = true;
    },
    page: () => page,
  };
  const page = {
    locator: (selector: string) => selector.includes("data-composer-navigation-target")
      ? { count: async () => 1, first: () => trigger }
      : { count: async () => 0, first: () => trigger },
    getByRole: (role: string) => ({
      filter: () => role === "menuitemradio" && state.open
        ? { count: async () => items.length, nth: (i: number) => items[i], first: () => items[0] }
        : { count: async () => 0, nth: () => items[0], first: () => items[0] },
    }),
    keyboard: { press: async () => { state.open = false; } },
  };
  const container = {
    page: () => page,
    getByRole: () => ({ filter: () => ({ count: async () => 0, first: () => trigger }) }),
  };
  const checkpoints: string[] = [];
  await setChatGptThinkMode(container as never, true,
    async checkpoint => { checkpoints.push(checkpoint); });
  expect(state.checked.Think).toBe(true);
  expect(state.effort).toBe("medium");
  expect(checkpoints).toEqual(["think-enabled"]);

  // Already on (selected effort medium): no menu open needed.
  let clicks = 0;
  const readyTrigger = {
    ...trigger,
    evaluate: async () => ({
      pending: false, inert: false, disabled: false,
      selectedEffort: "medium", ariaLabel: "Select ChatGPT model",
      text: "Think", dataState: "closed",
    }),
    click: async () => { clicks += 1; },
  };
  const readyPage = {
    ...page,
    locator: () => ({ count: async () => 1, first: () => readyTrigger }),
  };
  await setChatGptThinkMode({ page: () => readyPage } as never, true);
  expect(clicks).toBe(0);
});

test("picker trigger click retries once after a DOM detach", async () => {
  let clicks = 0;
  const trigger = {
    click: async () => {
      clicks += 1;
      if (clicks === 1) throw new Error("locator.click: Timeout 5000ms exceeded. element was detached from the DOM, retrying");
    },
  };
  await clickPickerTrigger(trigger as never);
  expect(clicks).toBe(2);
});

test("Think picker clicks real 6 trigger over Think label chip and refocuses composer", async () => {
  // Observed 2026-12-29 trace aa5820f7da8d: the "6" button IS the real
  // picker trigger (aria-label "Select ChatGPT model", navTarget
  // reasoning, selectedEffort=none, haspopup=menu, in picker); the
  // exact-text "Think" button is a mode chip with none of those attrs
  // and clicking it opens no menu. After selection the composer textbox
  // must be re-clicked/focused or prompt input stays deactivated.
  const state = { open: false, effort: "none", chipClicks: 0, triggerClicks: 0,
    composerClicks: 0, composerFocused: false,
    checked: { Instant: true, Think: false } };
  const items = ["Instant", "Think"].map(label => ({
    innerText: async () => label,
    getAttribute: async (name: string) =>
      name === "aria-checked" ? String(state.checked[label as "Instant" | "Think"]) : null,
    click: async () => {
      state.checked = { Instant: label === "Instant", Think: label === "Think" };
      state.effort = label === "Think" ? "medium" : "none";
      state.open = false;
    },
  }));
  const trigger = {
    innerText: async () => "6",
    getAttribute: async (name: string) => name === "data-state"
      ? (state.open ? "open" : "closed")
      : name === "data-selected-reasoning-effort" ? state.effort
      : name === "aria-label" ? "Select ChatGPT model"
      : name === "data-composer-navigation-target" ? "reasoning"
      : name === "aria-haspopup" ? "menu" : null,
    evaluate: async () => ({
      pending: false, inert: false, disabled: false,
      selectedEffort: state.effort, ariaLabel: "Select ChatGPT model",
      text: "6", dataState: state.open ? "open" : "closed",
      navigationTarget: "reasoning", inModelPicker: true,
      ariaHaspopup: "menu", rect: { x: 1027, y: 454, width: 37, height: 36 },
    }),
    click: async () => { state.triggerClicks += 1; state.open = true; },
    page: () => page,
  };
  const chip = {
    innerText: async () => "Think",
    getAttribute: async (name: string) => name === "data-state" ? "closed" : null,
    evaluate: async () => ({
      pending: false, inert: false, disabled: false,
      selectedEffort: null, ariaLabel: null,
      text: "Think", dataState: "closed",
      navigationTarget: null, inModelPicker: true,
      ariaHaspopup: null, rect: { x: 937, y: 454, width: 90, height: 36 },
    }),
    click: async () => { state.chipClicks += 1; },
    page: () => page,
  };
  const both = [chip, trigger];
  const composer = {
    evaluate: async (fn: (el: unknown) => unknown) =>
      String(fn).includes("activeElement") ? state.composerFocused : true,
    click: async () => { state.composerClicks += 1; state.composerFocused = true; },
    focus: async () => { state.composerFocused = true; },
  };
  const page = {
    locator: () => ({
      count: async () => both.length,
      nth: (i: number) => both[i],
      first: () => both[0],
    }),
    getByRole: (role: string) => ({
      filter: () => role === "menuitemradio" && state.open
        ? { count: async () => items.length, nth: (i: number) => items[i], first: () => items[0] }
        : { count: async () => 0, nth: () => items[0], first: () => items[0] },
    }),
    keyboard: { press: async () => { state.open = false; } },
  };
  const container = {
    page: () => page,
    locator: (selector: unknown) => String(selector).includes("prompt-textarea")
      ? { count: async () => 1, first: () => composer,
          filter: () => ({ count: async () => 1, first: () => composer }) }
      : { count: async () => 0, first: () => trigger },
    getByRole: () => ({ filter: () => ({ count: async () => 0, first: () => trigger }) }),
  };
  await setChatGptThinkMode(container as never, true);
  expect(state.chipClicks).toBe(0);
  expect(state.triggerClicks).toBe(1);
  expect(state.checked.Think).toBe(true);
  expect(state.effort).toBe("medium");
  expect(state.composerClicks).toBe(1);
  expect(state.composerFocused).toBe(true);
});

test("Think menu-open failure is bounded with inventory, not stage timeout", async () => {
  const trigger = {
    innerText: async () => "Think",
    getAttribute: async () => null,
    evaluate: async () => ({
      pending: false, inert: false, disabled: false, selectedEffort: "none",
      ariaLabel: "Select ChatGPT model", text: "Think", dataState: "closed",
      navigationTarget: "reasoning", inModelPicker: true,
      ariaHaspopup: "menu", rect: { x: 1107, y: 493, width: 90, height: 36 },
    }),
    click: async () => {},
    page: () => page,
  };
  const page = {
    getByRole: () => ({ filter: () => ({ count: async () => 0, nth: () => trigger, first: () => trigger }) }),
    keyboard: { press: async () => {} },
  };
  const started = Date.now();
  const result = await setChatGptThinkModeViaMenuTrigger(
    trigger as never, true, undefined, page as never, 1_500);
  expect(result.ok).toBe(false);
  expect(result.detail).toContain("within 1500ms");
  expect(result.detail).toContain("menu inventory: []");
  expect(Date.now() - started).toBeLessThan(5_000);
});

test("Think activation bounds a hanging click and fails with inventory", async () => {
  // Traces abc584af11fc/36c651bea155: silence after candidates log,
  // 120s stage timeout. A click whose actionability wait never
  // resolves must be cut by the activation budget, then the menu
  // path fails with inventory well inside 25s.
  const state = { open: false };
  const trigger = {
    innerText: async () => "6",
    getAttribute: async (name: string) => name === "data-state"
      ? (state.open ? "open" : "closed")
      : name === "aria-expanded" ? String(state.open) : null,
    evaluate: async () => ({
      pending: false, inert: false, disabled: false, selectedEffort: "none",
      ariaLabel: "Select ChatGPT model", text: "6", dataState: "closed",
      navigationTarget: "reasoning", inModelPicker: true,
      ariaHaspopup: "menu", rect: { x: 1027, y: 454, width: 37, height: 36 },
    }),
    click: () => new Promise(() => {}), // hangs forever
    focus: async () => {},
    press: async () => {},
    page: () => page,
  };
  const page = {
    getByRole: () => ({ filter: () => ({ count: async () => 0, nth: () => trigger, first: () => trigger }) }),
    keyboard: { press: async () => {} },
  };
  const started = Date.now();
  const result = await setChatGptThinkModeViaMenuTrigger(
    trigger as never, true, undefined, page as never, 8_000);
  expect(result.ok).toBe(false);
  expect(result.detail).toContain("menu inventory: []");
  expect(Date.now() - started).toBeLessThan(12_000);
}, 15_000);

test("Think activation falls back to keyboard Enter when click does not open", async () => {
  const state = { open: false, effort: "none", keys: [] as string[],
    checked: { Instant: true, Think: false } };
  const items = ["Instant", "Think"].map(label => ({
    innerText: async () => label,
    getAttribute: async (name: string) =>
      name === "aria-checked" ? String(state.checked[label as "Instant" | "Think"]) : null,
    click: async () => {
      state.checked = { Instant: label === "Instant", Think: label === "Think" };
      state.effort = label === "Think" ? "medium" : "none";
      state.open = false;
    },
  }));
  const trigger = {
    innerText: async () => "6",
    getAttribute: async (name: string) => name === "data-state"
      ? (state.open ? "open" : "closed")
      : name === "aria-expanded" ? String(state.open)
      : name === "data-selected-reasoning-effort" ? state.effort : null,
    evaluate: async () => ({
      pending: false, inert: false, disabled: false,
      selectedEffort: state.effort, ariaLabel: "Select ChatGPT model",
      text: "6", dataState: state.open ? "open" : "closed",
      navigationTarget: "reasoning", inModelPicker: true,
      ariaHaspopup: "menu", rect: { x: 1027, y: 454, width: 37, height: 36 },
    }),
    click: async () => {}, // lands but menu does not open
    focus: async () => {},
    page: () => page,
  };
  const page = {
    getByRole: (role: string) => ({
      filter: () => role === "menuitemradio" && state.open
        ? { count: async () => items.length, nth: (i: number) => items[i], first: () => items[0] }
        : { count: async () => 0, nth: () => items[0], first: () => items[0] },
    }),
    keyboard: { press: async (key: string) => {
      state.keys.push(key);
      if (key === "Enter") state.open = true;
      if (key === "Escape") state.open = false;
    } },
  };
  const result = await setChatGptThinkModeViaMenuTrigger(
    trigger as never, true, undefined, page as never, 10_000);
  expect(result.ok).toBe(true);
  expect(state.keys).toContain("Enter");
  expect(state.checked.Think).toBe(true);
  expect(state.effort).toBe("medium");
});
