import assert from 'node:assert/strict';
import test from 'node:test';
import { buildFocusedReleaseNotes, checkEditsMatchFeatures, splitReleaseIntoFeatures, isReasoningModel, modelRequestSettings, modelFromEnv } from '../lib/release-feature-match.js';

const notes = `2.91 Release Notes
Bulk Actions for Assigning or Closing Cases
Previously, bulk actions were limited to 100 cases at a time. Now, users can update all cases matching their filters.
Update a Customer's Number When They Text from a New Phone
If a customer texts in from a new phone number, you can now move that number onto their existing contact yourself.
New Time Zone Options for Canada and Arizona
Active Hours now include time zones for Manitoba and Arizona.`;
const features = ['Bulk Actions for Assigning or Closing Cases', "Update a Customer's Number When They Text from a New Phone", 'Web App: New Time Zone Options for Canada and Arizona'];

test('splits release notes into one block per feature', () => {
  const sections = splitReleaseIntoFeatures(notes, features);
  assert.equal(sections.size, 3);
  assert.match(sections.get(features[0]), /100 cases/);
  assert.doesNotMatch(sections.get(features[0]), /new phone number/);
  assert.match(sections.get(features[2]), /Manitoba/); // found via the part after "Web App:"
});

test('shows only matched feature text, other features as titles', () => {
  const focus = buildFocusedReleaseNotes(notes, [features[0]], features);
  assert.equal(focus.usedFallback, false);
  assert.match(focus.text, /100 cases/);
  assert.doesNotMatch(focus.text, /move that number onto their existing contact/);
  assert.match(focus.text, /- Update a Customer's Number/);
});

test('falls back to full notes when nothing was matched', () => {
  const focus = buildFocusedReleaseNotes(notes, [], features);
  assert.equal(focus.usedFallback, true);
  assert.match(focus.text, /move that number/);
  assert.deepEqual(focus.allowedFeatures, features);
});

test('rejects edits citing an unmatched feature or quoting another feature', () => {
  const focus = buildFocusedReleaseNotes(notes, [features[0]], features);
  const good = [{ feature: features[0], releaseEvidence: 'Now, users can update all cases matching their filters.' }];
  assert.equal(checkEditsMatchFeatures(good, focus).ok, true);
  const wrongFeature = [{ feature: features[1], releaseEvidence: 'you can now move that number onto their existing contact yourself' }];
  assert.match(checkEditsMatchFeatures(wrongFeature, focus).reason, /not a feature this article was matched to/);
  const missing = [{ releaseEvidence: 'Now, users can update all cases' }];
  assert.equal(checkEditsMatchFeatures(missing, focus).ok, false);
  const wrongQuote = [{ feature: features[0], releaseEvidence: 'Active Hours now include time zones for Manitoba' }];
  assert.match(checkEditsMatchFeatures(wrongQuote, focus).reason, /does not come from/);
});

test('recognises reasoning models', () => {
  assert.equal(isReasoningModel('gpt-5.5'), true);
  assert.equal(isReasoningModel('o3'), true);
  assert.equal(isReasoningModel('gpt-4o'), false);
});

test('skips a table of contents and uses each feature\'s real section', () => {
  const withToc = `In this release:\n${features[0]}\n${features[1]}\nNew Time Zone Options for Canada and Arizona\n\n${notes}`;
  const sections = splitReleaseIntoFeatures(withToc, features);
  assert.match(sections.get(features[0]), /100 cases/);
  assert.match(sections.get(features[1]), /existing contact/);
});

test('picks request settings that each kind of model accepts', () => {
  assert.deepEqual(modelRequestSettings('gpt-4o', { temperature: 0.3, maxTokens: 2500, effort: 'low' }),
    { temperature: 0.3, max_tokens: 2500 });
  assert.deepEqual(modelRequestSettings('gpt-5.5', { temperature: 0.3, maxTokens: 2500, effort: 'low' }),
    { max_completion_tokens: 10500, reasoning_effort: 'low' });
});

test('reads a model from the environment, falling back when unset or blank', () => {
  delete process.env.ADP_TEST_MODEL;
  assert.equal(modelFromEnv('ADP_TEST_MODEL', 'gpt-5.5'), 'gpt-5.5');
  process.env.ADP_TEST_MODEL = '  ';
  assert.equal(modelFromEnv('ADP_TEST_MODEL', 'gpt-5.5'), 'gpt-5.5');
  process.env.ADP_TEST_MODEL = 'gpt-4o';
  assert.equal(modelFromEnv('ADP_TEST_MODEL', 'gpt-5.5'), 'gpt-4o');
  delete process.env.ADP_TEST_MODEL;
});
