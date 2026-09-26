import test from "node:test";
import assert from "node:assert/strict";
import * as notebookDom from "../src/lib/notebookDom";

function createControl(overrides: Record<string, any> = {}): any {
  return {
    disabled: false,
    hidden: false,
    checked: false,
    getAttribute: () => null,
    click() {
      this.checked = !this.checked;
    },
    ...overrides
  };
}

function createDocument(overrides: Record<string, any> = {}): any {
  return {
    defaultView: {
      getComputedStyle: () => ({ display: "block", visibility: "visible" })
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    ...overrides
  };
}

test("findChatInput and findChatSubmit prefer the chat structure without language text", () => {
  const submit = createControl();
  const form = {
    querySelector: (selector) => selector === 'button[type="submit"]' ? submit : null,
    querySelectorAll: (selector) => selector === 'button[type="submit"]' ? [submit] : []
  };
  const input = createControl({
    closest: (selector) => selector === "form" ? form : selector === ".chat-panel" ? chatPanel : null
  });
  const chatPanel = {
    querySelectorAll: (selector) => {
      if (selector === "textarea") return [input];
      if (selector === 'button[type="submit"]') return [submit];
      return [];
    }
  };
  const doc = createDocument({
    querySelector: (selector) => selector === ".chat-panel" ? chatPanel : null,
    querySelectorAll: (selector) => selector === "textarea" ? [input] : []
  });
  const panelRoot = { contains: () => false };

  assert.equal(notebookDom.findChatInput(doc, panelRoot as any), input);
  assert.equal(notebookDom.findChatPanel(input, doc), chatPanel as any);
  assert.equal(notebookDom.findChatSubmit(input, chatPanel as any, doc, panelRoot as any), submit);
});

test("findChatInput supports the Traditional Chinese label fallback", () => {
  const input = createControl({ closest: () => null });
  const doc = createDocument({
    querySelectorAll: (selector) =>
      selector === 'textarea[aria-label="查詢方塊"]' ? [input] : []
  });

  assert.equal(notebookDom.findChatInput(doc, null), input);
});

test("new chat-panel and nested submit button work without localized labels or submit type", () => {
  const submit = createControl();
  const form = {
    querySelector: (s: string) => s === '.submit-button button' ? submit : null,
    querySelectorAll: (s: string) => s === '.submit-button button' ? [submit] : []
  };
  const input = createControl({ closest: (s: string) => s === 'form' ? form : s === 'chat-panel' ? chatPanel : null });
  const chatPanel = { querySelectorAll: (s: string) => s === 'textarea' ? [input] : [] };
  const doc = createDocument({
    querySelector: (s: string) => s === 'chat-panel' ? chatPanel : null,
    querySelectorAll: (s: string) => s === 'textarea' ? [input] : []
  });
  assert.equal(notebookDom.findChatPanel(input, doc), chatPanel);
  assert.equal(notebookDom.findChatInput(doc, null), input);
  assert.equal(notebookDom.findChatSubmit(input, chatPanel as any, doc, null), submit);
  doc.querySelector = () => null;
  assert.equal(notebookDom.findChatInput(doc, null), input, 'structural fallback recognizes the new button');
});

test("submit lookup rejects disabled, hidden, plugin and ambiguous controls", () => {
  const submit = createControl();
  const disabled = createControl({ disabled: true });
  const hidden = createControl({ parentElement: createControl({ hidden: true }) });
  const ariaDisabled = createControl({ getAttribute: (s: string) => s === 'aria-disabled' ? 'true' : null });
  const plugin = createControl();
  let buttons = [submit, disabled, hidden, ariaDisabled, plugin];
  const form = { querySelectorAll: () => buttons };
  const input = createControl({ closest: () => form });
  const doc = createDocument();
  const panel = { contains: (element: unknown) => element === plugin } as any;
  assert.equal(notebookDom.findChatSubmit(input, null, doc, panel), submit, 'overlapping selectors are deduplicated');
  buttons = [...buttons, createControl()];
  assert.equal(notebookDom.findChatSubmit(input, null, doc, panel), null);
  buttons = [disabled, hidden, ariaDisabled, plugin];
  assert.equal(notebookDom.findChatSubmit(input, null, doc, panel), null);
});

test("submit lookup does not escape the input form or fall back to unrelated global buttons", () => {
  const unrelated = createControl();
  const chatPanel = { querySelectorAll: () => [unrelated] };
  const doc = createDocument({ querySelectorAll: () => [unrelated] });
  const input = createControl({ closest: () => ({ querySelectorAll: () => [] }) });
  assert.equal(notebookDom.findChatSubmit(input, chatPanel as any, doc, null), null);
  input.closest = () => null;
  assert.equal(notebookDom.findChatSubmit(input, null, doc, null), null);
  assert.equal(notebookDom.findChatSubmit(input, chatPanel as any, doc, null), unrelated);
});

test("findChatPanel prefers the input's own panel over another document panel", () => {
  const own = {}, other = {};
  const input = createControl({ closest: (s: string) => s === '.chat-panel' ? own : null });
  const doc = createDocument({ querySelector: () => other });
  assert.equal(notebookDom.findChatPanel(input, doc), own);
});

test("findChatInput ignores textareas rendered inside the extension panel", () => {
  const pluginInput = createControl({ closest: () => null });
  const realInput = createControl({ closest: () => null });
  const chatPanel = {
    querySelectorAll: (selector) => selector === "textarea" ? [pluginInput, realInput] : []
  };
  const doc = createDocument({
    querySelector: (selector) => selector === ".chat-panel" ? chatPanel : null,
    querySelectorAll: () => []
  });
  const panelRoot = { contains: (element) => element === pluginInput };

  assert.equal(notebookDom.findChatInput(doc, panelRoot as any), realInput);
});

test("isNotebookAiGenerating detects the language-independent stop button structure", () => {
  const stopButton = createControl({
    classList: { contains: (name) => name === "stop-button" },
    textContent: "stop"
  });
  const chatPanel = {
    querySelectorAll: (selector) => selector === "button" ? [stopButton] : []
  };
  const doc = createDocument();

  assert.equal(notebookDom.isNotebookAiGenerating(doc, chatPanel as any, null), true);
  stopButton.hidden = true;
  assert.equal(notebookDom.isNotebookAiGenerating(doc, chatPanel as any, null), false);
});

test("source selection can select a subset and restore the snapshot", () => {
  const firstCheckbox = createControl({ checked: true });
  const secondCheckbox = createControl({ checked: true });
  const containers = [
    {
      querySelector: (selector) =>
        selector.startsWith("button") ? { getAttribute: () => "first.mp3" } : firstCheckbox
    },
    {
      querySelector: (selector) =>
        selector.startsWith("button") ? { getAttribute: () => "second.mp3" } : secondCheckbox
    }
  ];
  const doc = createDocument({
    querySelectorAll: (selector) =>
      selector === ".single-source-container" ? containers : []
  });
  const snapshot = notebookDom.captureSourceSelection(doc);
  const records = [{ sourceName: "second", sourceOriginalName: "second.mp3" }];
  const namesMatch = (left: unknown, right: unknown) =>
    String(left).replace(/\.mp3$/i, "").toLowerCase() === String(right).replace(/\.mp3$/i, "").toLowerCase();

  const result = notebookDom.selectSourcesForRecords(records as any, namesMatch, doc);
  assert.deepEqual(result.missing, []);
  assert.equal(firstCheckbox.checked, false);
  assert.equal(secondCheckbox.checked, true);
  assert.equal(notebookDom.sourcesAreSelected(records as any, doc), true);

  notebookDom.restoreSourceSelection(snapshot, doc);
  assert.equal(firstCheckbox.checked, true);
  assert.equal(secondCheckbox.checked, true);
});

test("source selection waits for newly rendered source controls", async () => {
  const firstCheckbox = createControl({ checked: true });
  const secondCheckbox = createControl({ checked: false });
  const containers = [
    {
      querySelector: (selector) =>
        selector.startsWith("button") ? { getAttribute: () => "first.mp3" } : firstCheckbox
    },
    {
      querySelector: (selector) =>
        selector.startsWith("button") ? { getAttribute: () => "second.mp3" } : secondCheckbox
    }
  ];
  let rendered = 1;
  const doc = createDocument({
    querySelectorAll: (selector) =>
      selector === ".single-source-container" ? containers.slice(0, rendered) : []
  });
  const records = [{ sourceName: "second", sourceOriginalName: "second.mp3" }];
  const result = await notebookDom.selectSourcesForRecordsWhenReady(
    records as any,
    (left, right) => String(left) === String(right),
    doc,
    {
      attempts: 3,
      delayMs: 100,
      wait: async () => { rendered = 2; }
    }
  );

  assert.deepEqual(result.missing, []);
  assert.equal(firstCheckbox.checked, false);
  assert.equal(secondCheckbox.checked, true);
});

test("getAiResponseTexts removes citation markers from cloned replies", () => {
  let markerRemoved = false;
  const clone = {
    textContent: '[{"source_name":"A","zh":"中文"}]',
    querySelectorAll: (selector) =>
      selector === ".citation-marker" ? [{ remove: () => { markerRemoved = true; } }] : []
  };
  const message = {
    querySelector: (selector) =>
      selector === ".message-text-content" ? { cloneNode: () => clone } : null
  };
  const responseRoot = {
    querySelectorAll: (selector) =>
      selector === ".to-user-message-inner-content" ? [message] : []
  };

  assert.deepEqual(notebookDom.getAiResponseTexts(responseRoot as any), [
    '[{"source_name":"A","zh":"中文"}]'
  ]);
  assert.equal(markerRemoved, true);
});

test("getUserMessageTexts reads submitted prompts independently from AI replies", () => {
  const responseRoot = {
    querySelectorAll: (selector) => selector === ".from-user-message-inner-content"
      ? [{ querySelector: () => ({ textContent: "  prompt sent  " }) }]
      : []
  };

  assert.deepEqual(notebookDom.getUserMessageTexts(responseRoot as any), ["prompt sent"]);
});
