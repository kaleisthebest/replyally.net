import test from "node:test";
import assert from "node:assert/strict";
import { parseNames, matches, renderReport } from "./worker.js";

test("parses the last businesses JSON line", () => {
  const t = 'Try A.\n{"businesses": ["Old"]}\nMore\n{"businesses": ["Pat Dolan Plumbing", " Joe\'s "]}';
  assert.deepEqual(parseNames(t), ["Pat Dolan Plumbing", "Joe's"]);
  assert.deepEqual(parseNames("no json"), []);
  assert.deepEqual(parseNames('{"businesses": [oops]}'), []);
});

test("matches on distinctive words, ignoring suffixes", () => {
  assert.ok(matches("Pat Dolan Plumbing", ["Pat Dolan Plumbing & Heating Inc"]));
  assert.ok(matches("Smile Dental PLLC", ["Smile Dental"]));
  assert.ok(!matches("Pat Dolan Plumbing", ["Roto-Rooter"]));
  assert.ok(!matches("Inc LLC", ["Anything"]));
});

test("report escapes names and shows the score", () => {
  const html = renderReport({
    business: { name: "A<b>", category: "dentist", area: "Mineola, NY" }, checked_at: "2026-11-28",
    model: "claude-opus-5-5", score: 1, out_of: 5, top_competitors: [["X", 2]],
    questions: [{ question: "Q?", mentioned: true, position: 2, businesses: [] }],
  });
  assert.ok(html.includes("A&lt;b&gt;") && !html.includes("A<b>"));
  assert.ok(html.includes("1 of 5") && html.includes("Yes, #2"));
});
