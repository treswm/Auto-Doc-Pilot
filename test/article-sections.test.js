import assert from "node:assert/strict";
import test from "node:test";
import { locateEditRange, sectionRange, findSectionHeading, articleHeadings, findDroppedContent } from "../lib/article-sections.js";

// Shapes taken from the Release 2.91 failures (trimmed).
const userRoles = [
  '<h1 id="a">What are User Roles?</h1><p>Intro.</p>',
  '<h1 id="b"> </h1>',
  '<h1 id="c">Types of Roles</h1><p>There are several roles. Admins have the ability to change or add a role to a certain user. Users may also be assigned more than one role (e.g. Operator + Analyst).</p>',
  '<h3>General Permissions</h3><table><tr><td>big table</td></tr></table>',
  '<h2> </h2><h2>System Admin</h2><p>System Admins can do everything.</p>',
  '<h2>Admin</h2><p>Admins now have expanded visibility and configuration options within the <strong>Settings</strong> tab, but with limited access compared to System Admins. Admins can:</p><ul><li>Edit users</li></ul>',
  '<h2> </h2><h2>Supervisor</h2><p>Supervisors manage teams.</p>',
].join("");

const auditLog = [
  '<h3>Table of Contents</h3><ul><li>links</li></ul>',
  '<h1>What does the Audit Log track?</h1><div><span>The Audit Log captures four different categories of data from within a case</span></div>',
  '<p>Below is the current list of the tracked event types and their names:</p><ol><li>Create New</li><li>Needs Attention</li></ol>',
  '<h1>Is there a limit to how many events the Audit Log will track for a long case? </h1><p>Up to 500 events.</p>',
].join("");

const orgSettings = [
  '<h2>What Settings are Configurable in Org Settings?</h2><h3>Inactivity Auto Reply</h3><p>Auto reply text.</p>',
  '<h2>Opt-In Messages</h2><p>With this setting, you are able to configure the Welcome Flow for Claim or General Case Types.</p>',
  '<p><span>Opt-In Confirmation</span> - this is the message that is sent following a "Yes" from your customer. We recommend introducing the assignee here for cases that are created with a Primary Operator assigned.</p>',
  '<p><img src="https://example.com/confirm.png" alt="Opt In Confirmation Message.png"></p>',
  '<h2 id="spacer"> </h2><p>You may configure the welcome flow of users who have opted into texting in the past.</p>',
  '<h2>How to Save Changes to Org Settings</h2><p>Click save.</p>',
].join("");

const slice = (html, range) => html.slice(range.start, range.end);

test("finds sections that use <h1> headings", () => {
  const range = locateEditRange(auditLog, "What does the Audit Log track?", []);
  assert.ok(range, "h1 section should be found");
  assert.match(slice(auditLog, range), /^<h1>What does the Audit Log track\?<\/h1>/);
  assert.doesNotMatch(slice(auditLog, range), /Is there a limit/);
});

test("matches headings that differ slightly (case, punctuation, trailing space)", () => {
  const headings = articleHeadings(auditLog);
  assert.equal(headings[findSectionHeading(headings, "what does the audit log track")].display, "What does the Audit Log track?");
  assert.equal(headings[findSectionHeading(headings, "Is there a limit to how many events the Audit Log will track for a long case?")].level, 1);
});

test("matches a renamed section when the wording is close, but not when it is ambiguous", () => {
  const html = "<h2>Bulk Case Close</h2><p>a</p><h2>Bulk Case Reassignment</h2><p>b</p>";
  const headings = articleHeadings(html);
  assert.equal(headings[findSectionHeading(headings, "Bulk Case Closure")].display, "Bulk Case Close");
  const twins = articleHeadings("<h2>Assign Cases Faster</h2><h2>Close Cases Faster</h2>");
  assert.equal(findSectionHeading(twins, "Cases Faster"), -1);
});

test("falls back to the quoted article text when the named section does not exist", () => {
  const range = locateEditRange(auditLog, "What Event Types are Tracked in the Case Audit Log?", [
    "Below is the current list of the tracked event types and their names:",
  ]);
  assert.ok(range);
  assert.equal(range.matchedBy, "sourceQuote");
  assert.equal(range.heading, "What does the Audit Log track?");
  assert.match(slice(auditLog, range), /Needs Attention<\/li><\/ol>$/);
});

test("narrows a long nested section to the part that holds the quoted text", () => {
  const full = sectionRange(userRoles, "Types of Roles");
  assert.match(slice(userRoles, full), /<h2>Admin<\/h2>/, "the full h1 section contains nested h2 roles");
  const range = locateEditRange(userRoles, "Types of Roles", ["Admins have the ability to change or add a role to a certain user."]);
  const part = slice(userRoles, range);
  assert.match(part, /^<h1 id="c">Types of Roles<\/h1>/);
  assert.doesNotMatch(part, /General Permissions|System Admin|<h2>Admin/);
});

test("a nested sub-heading is found on its own", () => {
  const range = locateEditRange(userRoles, "Admin", ["but with limited access compared to System Admins"]);
  const part = slice(userRoles, range);
  assert.match(part, /^<h2>Admin<\/h2>/);
  assert.doesNotMatch(part, /Supervisor|System Admins can do everything/);
});

test("empty spacer headings do not cut a section short", () => {
  const part = slice(orgSettings, sectionRange(orgSettings, "Opt-In Messages"));
  assert.match(part, /opted into texting in the past/);
  assert.doesNotMatch(part, /How to Save Changes/);
});

test("returns null when neither the heading nor the quoted text exists", () => {
  assert.equal(locateEditRange(auditLog, "Billing", ["This sentence is not in the article at all."]), null);
});

test("flags a rewrite that deletes unrelated sentences and images (Org Settings case)", () => {
  const before = slice(orgSettings, sectionRange(orgSettings, "Opt-In Messages"));
  const quote = 'Opt-In Confirmation - this is the message that is sent following a "Yes" from your customer.';
  const rewrite = '<h2>Opt-In Messages</h2><p>With this setting, you are able to configure the Welcome Flow for Claim or General Case Types.</p><p><strong>Opt-In Confirmation</strong> - This message is no longer sent for inbound Service texts.</p><p>You may configure the welcome flow of users who have opted into texting in the past.</p>';
  const dropped = findDroppedContent(before, rewrite, [quote]);
  assert.deepEqual(dropped.sentences, ["We recommend introducing the assignee here for cases that are created with a Primary Operator assigned."]);
  assert.deepEqual(dropped.images, ["https://example.com/confirm.png"]);
});

test("an additive note passes the dropped-content check", () => {
  const before = slice(orgSettings, sectionRange(orgSettings, "Opt-In Messages"));
  const additive = before.replace('<h2 id="spacer">', "<p><strong>Note:</strong> Service texts are opted in automatically.</p><h2 id=\"spacer\">");
  assert.deepEqual(findDroppedContent(before, additive, []), { sentences: [], images: [] });
});

test("replacing the exact quoted sentence is allowed", () => {
  const before = "<h1>Types of Roles</h1><p>Admins have the ability to change or add a role to a certain user. Users may also be assigned more than one role.</p>";
  const after = "<h1>Types of Roles</h1><p>Admins have the ability to change or add a role to a certain user, except for the Admin role when the restriction is on. Users may also be assigned more than one role.</p>";
  assert.deepEqual(findDroppedContent(before, after, ["Admins have the ability to change or add a role to a certain user."]).sentences, []);
});
