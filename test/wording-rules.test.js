import assert from "node:assert/strict";
import test from "node:test";
import { NO_HISTORY_RULE, findNewHistoryPhrases } from "../lib/wording-rules.js";

test("catches the 2.91 wording that mentioned the old 100-case limit", () => {
  const before = "<p>Bulk actions are limited to 100 cases at a time.</p>";
  const after = "<p>The Hi Marley web app offers Bulk actions for ease of managing cases at scale! You can now update all cases matching your filters in a single action, without the previous 100-case limit.</p>";
  const found = findNewHistoryPhrases(before, after);
  assert.equal(found.length, 1);
  assert.match(found[0], /previous 100-case limit/);
});

test("accepts wording that states only how it works today", () => {
  const after = "<p>The Hi Marley web app offers Bulk Actions for managing cases at scale. Update all cases that match your filters in a single action.</p>";
  assert.deepEqual(findNewHistoryPhrases("<p>Old text.</p>", after), []);
});

test("ignores history wording the article already had", () => {
  const same = "<p>Previously saved drafts are listed here, and this sentence was already in the article.</p>";
  assert.deepEqual(findNewHistoryPhrases(same, same), []);
});

test("flags other ways of comparing with the past", () => {
  for (const text of ["Admins can no longer be assigned by Admins.", "Reports used to take a day.", "Until now, this required support.", "Now you can export every case."]) {
    assert.equal(findNewHistoryPhrases("<p>x</p>", `<p>${text}</p>`).length, 1, text);
  }
});

test("the rule text is what the prompts receive", () => {
  assert.match(NO_HISTORY_RULE, /Never mention what it used to do/);
  assert.match(NO_HISTORY_RULE, /100-case limit/);
});
