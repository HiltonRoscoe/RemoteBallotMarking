"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { execFileSync } = require("node:child_process");

const root = path.join(__dirname, "..");

function read(rel) {
  return fs.readFileSync(path.join(root, rel), "utf8");
}

function unescapeXml(text) {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function scriptBodies(xml) {
  const bodies = [];
  const re = /<script\b[^>]*>([\s\S]*?)<\/script>/g;
  let match;
  while ((match = re.exec(xml))) {
    const source = unescapeXml(match[1]).replace(/<\?[\s\S]*?\?>/g, "");
    bodies.push(source);
  }
  return bodies;
}

function loadEncoder() {
  const xml = read("xdp/fragments/BasicSelectionCoding.xdp");
  const body = scriptBodies(xml).find((script) => script.includes("function encodeSelections"));
  assert.ok(body, "BasicSelectionCoding.xdp must define encodeSelections");
  const factory = new Function(`${body}\nreturn { encodeSelections, escapeBarcodeName };`);
  return factory();
}

function nodeList(items) {
  return {
    length: items.length,
    item(index) {
      return items[index];
    },
  };
}

function field(value) {
  return { rawValue: value };
}

function selection(code, selected, writeInName) {
  return {
    SelectionCode: field(code),
    Selected: field(selected),
    WriteInName: field(writeInName),
  };
}

function contest(raceCode, groups) {
  return {
    RaceCode: field(raceCode),
    resolveNodes(expr) {
      if (expr.indexOf("Candidate") !== -1) return nodeList(groups.candidates || []);
      if (expr.indexOf("ReferendumOption") !== -1) return nodeList(groups.referendums || []);
      if (expr.indexOf("WriteIn") !== -1) return nodeList(groups.writeIns || []);
      return nodeList([]);
    },
  };
}

test("write-in barcode uses the tested selection and escapes delimiters", () => {
  const { encodeSelections, escapeBarcodeName } = loadEncoder();
  assert.equal(escapeBarcodeName('A"B;C:D!E\\F'), 'A\\"B\\;C\\:D\\!E\\\\F');

  const encoded = encodeSelections(nodeList([
    contest("C0", {
      writeIns: [selection("W0", "true", "First")],
    }),
    contest("C1", {
      candidates: [selection("CAN", "true", null)],
      referendums: [selection("YES", "true", null)],
      writeIns: [
        selection("W-unmarked", "", 'Ignore "me"'),
        selection("W1", "true", 'Ann; "Jo": 2!'),
        selection("W2", "2", "Ranked\\Name"),
      ],
    }),
  ]));

  assert.equal(
    encoded,
    'C0:W0;"First";C1:CAN;YES;W1;"Ann\\; \\"Jo\\"\\: 2\\!";W2;"Ranked\\\\Name"!2;'
  );
  assert.equal(encoded.includes("Ignore"), false);
  assert.equal(encoded.includes("First"), true);
});

test("reference barcode script indexes the tested write-in and escapes the name", () => {
  const xml = read("xdp/reference_implementation.xdp");
  const barcode = scriptBodies(xml).find((script) => script.includes("function escapeBarcodeName") && script.includes("BallotChoices.WriteIn"));
  assert.ok(barcode, "reference_implementation.xdp barcode calculate must escape write-in names");
  assert.equal(barcode.includes("oChoices.item(i).Name"), false);
  assert.equal(barcode.includes("oChoices.item(j).Name"), true);

  const xfa = {
    resolveNodes() {
      return nodeList([
        {
          RaceCode: field("R1"),
          resolveNodes(expr) {
            if (expr.indexOf("Candidate") !== -1) {
              return nodeList([{ Selected: field("true"), Code: field("C9"), Name: field("nope") }]);
            }
            return nodeList([
              { Selected: field(""), Name: field("skip"), Code: field("NO") },
              { Selected: field("true"), Name: field('Pat; "Q":!'), Code: field("WI") },
            ]);
          },
        },
      ]);
    },
  };
  const runtime = new Function("xfa", `${barcode}\nreturn values;`);
  const values = runtime.call({}, xfa);
  assert.equal(values, 'R1:C9;WI;"Pat\\; \\"Q\\"\\:\\!";');
});
