import test from "node:test";
import assert from "node:assert/strict";
import {
  detectGoogleTranslateGate,
  joinTranslatedChunks,
  mapTargetLangToGoogleCode,
  parseBatchexecuteMkEwbcsIndexed,
  splitTextForGoogleTranslate
} from "../src/lib/googleTranslate";

test("mapTargetLangToGoogleCode maps common labels and ISO codes", () => {
  assert.equal(mapTargetLangToGoogleCode("简体中文"), "zh-CN");
  assert.equal(mapTargetLangToGoogleCode("繁体中文"), "zh-TW");
  assert.equal(mapTargetLangToGoogleCode("繁體中文"), "zh-TW");
  assert.equal(mapTargetLangToGoogleCode("English"), "en");
  assert.equal(mapTargetLangToGoogleCode("日本語"), "ja");
  assert.equal(mapTargetLangToGoogleCode("한국어"), "ko");
  assert.equal(mapTargetLangToGoogleCode("fr"), "fr");
  assert.equal(mapTargetLangToGoogleCode(""), "zh-CN");
});

test("splitTextForGoogleTranslate splits paragraphs and long lines while preserving joiners", () => {
  const short = splitTextForGoogleTranslate("Hello world", 50);
  assert.deepEqual(short.chunks, ["Hello world"]);
  assert.deepEqual(short.joiners, []);

  const multiPara = "First paragraph here.\n\nSecond paragraph here.\n\nThird paragraph here.";
  const split = splitTextForGoogleTranslate(multiPara, 30);
  assert.equal(split.chunks.length, 3);
  assert.equal(joinTranslatedChunks(split.chunks, split.joiners), multiPara);

  const longLine = "Sentence one. Sentence two. Sentence three. Sentence four.";
  const splitLine = splitTextForGoogleTranslate(longLine, 28);
  assert.ok(splitLine.chunks.length >= 2);
  assert.ok(splitLine.chunks.every((c) => c.length <= 28));
  assert.equal(joinTranslatedChunks(splitLine.chunks, splitLine.joiners), longLine);
});

test("parseBatchexecuteMkEwbcsIndexed restores ordered slots from out-of-order RPC chunks", () => {
  const inner1 = JSON.stringify([[null, null, "en"], [[[null, null, null, null, null, [["你好", null], ["世界", null]]]]]]);
  const inner2 = JSON.stringify([[null, null, "my"], [[[null, null, null, null, null, [["第二段译文", null]]]]]]);
  const raw = [
    ")]}'",
    "123",
    JSON.stringify([
      ["wrb.fr", "MkEWBc", inner2, null, null, null, "2"],
      ["wrb.fr", "MkEWBc", inner1, null, null, null, "1"]
    ])
  ].join("\n");

  const parsed = parseBatchexecuteMkEwbcsIndexed(raw, 2);
  assert.equal(parsed.length, 2);
  assert.deepEqual(parsed[0], { detectedLang: "en", translatedText: "你好世界" });
  assert.deepEqual(parsed[1], { detectedLang: "my", translatedText: "第二段译文" });
});

test("detectGoogleTranslateGate flags real CAPTCHA/sorry gates without false-positiving on normal responses", () => {
  assert.equal(detectGoogleTranslateGate("https://www.google.com/sorry/index?continue=...", "").blocked, true);
  assert.equal(detectGoogleTranslateGate("https://translate.google.com/", "", true).blocked, true);
  assert.equal(
    detectGoogleTranslateGate("https://translate.google.com/", "Our systems have detected unusual traffic from your computer network").blocked,
    true
  );
  // Normal batchexecute response containing translated words like "unusual traffic" must NOT trigger gate
  assert.equal(
    detectGoogleTranslateGate(
      "https://translate.google.com/_/TranslateWebserverUi/data/batchexecute",
      ")]}'\n123\n[[\"wrb.fr\",\"MkEWBc\",\"unusual traffic recaptcha\"]]"
    ).blocked,
    false
  );
  // Normal footer mentioning recaptcha must NOT trigger gate when no CAPTCHA DOM exists
  assert.equal(
    detectGoogleTranslateGate("https://translate.google.com/", "Google Translate Privacy Terms protected by reCAPTCHA", false).blocked,
    false
  );
});
