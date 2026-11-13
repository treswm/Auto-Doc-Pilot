import assert from 'node:assert/strict';
import test from 'node:test';
import { buildReviewData, buildReviewDropHtml, buildReviewIndexPdf, countEdits, reviewDropSlug, reviewDropsEnabled } from '../lib/review-drop.js';

const base = '<h2>Intro</h2><p>Hello.</p><h2>Setup</h2><p>Old step.</p>';
const sectionChanges = [{
  section: 'Setup',
  before: '<h2>Setup</h2><p>Old step.</p>',
  after: '<h2>Setup</h2><p>New step.</p>',
  edits: [{ instruction: 'Update the step', proposedText: 'New step.', sourceQuote: 'Old step.', releaseEvidence: 'Now new.' }],
}];

test('slug is stable, lowercase and hyphen-only', () => {
  assert.equal(reviewDropSlug('Release 2.91', 15318300891283), 'adp-release-2-91-15318300891283');
  assert.equal(reviewDropSlug('', 7), 'adp-release-7');
});

test('review data has one step per proposed edit and keeps the original article', () => {
  const data = buildReviewData({ article: { id: 1, title: 'A' }, originalHtml: base, sectionChanges, releaseLabel: 'R', slug: 's' });
  assert.equal(countEdits(data), 1);
  assert.equal(data.baseHtml, base);
  assert.equal(data.changes[0].edits[0].id, 'c1e1');
});

test('sections with no edits are dropped', () => {
  const data = buildReviewData({ article: { id: 1, title: 'A' }, originalHtml: base, sectionChanges: [{ section: 'X', before: '', after: '', edits: [] }], slug: 's' });
  assert.equal(countEdits(data), 0);
});

test('page embeds data without letting article content close the script tag', () => {
  const data = buildReviewData({ article: { id: 1, title: '</script><b>x' }, originalHtml: '<p></script><script>alert(1)</script></p>', sectionChanges, slug: 's' });
  const html = buildReviewDropHtml(data);
  const jsonBlock = html.split('<script type="application/json" id="review-data">')[1].split('</script>')[0];
  assert.deepEqual(JSON.parse(jsonBlock).baseHtml, data.baseHtml);
  assert.match(html, /<title>Review: &lt;\/script&gt;&lt;b&gt;x<\/title>/);
});

test('PDF index builds', async () => {
  const pdf = await buildReviewIndexPdf({ releaseLabel: 'Release 1', drops: [{ title: 'A', url: 'https://drop.example/view/a', editCount: 2 }] });
  assert.equal(pdf.subarray(0, 4).toString(), '%PDF');
});

test('REVIEW_DROPS=off disables Drops', () => {
  const previous = process.env.REVIEW_DROPS;
  process.env.REVIEW_DROPS = 'off';
  assert.equal(reviewDropsEnabled(), false);
  delete process.env.REVIEW_DROPS;
  assert.equal(reviewDropsEnabled(), true);
  if (previous !== undefined) process.env.REVIEW_DROPS = previous;
});

test('internal sharing is on by default and REVIEW_DROP_SHARE=off keeps Drops private', async () => {
  const { reviewDropShareEnabled } = await import('../lib/review-drop.js');
  const previous = process.env.REVIEW_DROP_SHARE;
  delete process.env.REVIEW_DROP_SHARE;
  assert.equal(reviewDropShareEnabled(), true);
  process.env.REVIEW_DROP_SHARE = 'off';
  assert.equal(reviewDropShareEnabled(), false);
  if (previous === undefined) delete process.env.REVIEW_DROP_SHARE; else process.env.REVIEW_DROP_SHARE = previous;
});

test('Drop page uses "Submit your decision", submits a survey, and jumps there after the last edit', async () => {
  const { buildReviewData, buildReviewDropHtml } = await import('../lib/review-drop.js');
  const data = buildReviewData({
    article: { id: 1, title: 'A', html_url: 'https://x' }, originalHtml: '<p>a</p>', releaseLabel: 'Release T', editUrl: '', slug: 't',
    sectionChanges: [{ section: 'S', before: '<p>a</p>', after: '<p>b</p>', edits: [{ instruction: 'i' }] }],
  });
  const html = buildReviewDropHtml(data);
  assert.match(html, /<h2>Submit your decision<\/h2>/);
  assert.doesNotMatch(html, /Send back your decisions/);
  assert.match(html, /id="submit"[^>]*>Submit your decision</);
  assert.match(html, /Drop\.survey\.submit\("review-decision"/);
  assert.match(html, /setTimeout\(goToSubmit, 220\)/);
});
