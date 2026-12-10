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

test("sample ballots validate against the shipped schemas", () => {
  const schema410 = read("xsd/410-ballots-v7-0.xsd");
  assert.equal(schema410.includes('name="Id" fixed="410" use="required"'), true);
  assert.equal(read("xml/Nov14-HR-RBM.xml").includes('<EML Id="410"'), true);
  execFileSync("xmllint", ["--noout", "--schema", "xsd/410-ballots-v7-0.xsd", "xml/Nov14-EML-410.xml"], { cwd: root });
  execFileSync("xmllint", ["--noout", "--schema", "xsd/hr-rbm.xsd", "xml/Nov14-HR-RBM.xml"], { cwd: root });
});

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

function calculates(rel) {
  const xml = read(rel);
  const found = [];
  const re = /<calculate>\s*<script\b[^>]*>([\s\S]*?)<\/script>/g;
  let match;
  while ((match = re.exec(xml))) {
    found.push(unescapeXml(match[1]).replace(/<\?[\s\S]*?\?>/g, ""));
  }
  return found;
}

function runCalculate(source, resolveNode, resolveNodes) {
  const host = {
    rawValue: undefined,
    resolveNode,
    resolveNodes,
  };
  const run = new Function(source);
  run.call(host);
  return host.rawValue;
}

test("selection calculates assign this.rawValue for FPP, IRV, referendum, and write-in", () => {
  const contest = calculates("xdp/fragments/Contest.xdp");
  const bySource = {
    RaceCode: contest.filter((script) => script.includes('resolveNode("RaceCode")')),
    Code: contest.filter((script) => script.includes('resolveNode("Code")')),
    PartyId: contest.filter((script) => script.includes('resolveNode("PartyId")') && script.includes("this.rawValue")),
  };
  assert.equal(bySource.RaceCode.length, 4, "candidate, party, referendum, and write-in race codes");
  assert.equal(bySource.Code.length, 3, "candidate, referendum, and write-in selection codes");
  assert.equal(bySource.PartyId.length, 1, "party selection code");
  for (const script of [...bySource.RaceCode, ...bySource.Code, ...bySource.PartyId]) {
    assert.equal(script.trim().startsWith("this.rawValue ="), true, script);
  }

  const values = { RaceCode: "RACE", Code: "OPT", PartyId: "DEM" };
  const resolveNode = (name) => ({ rawValue: values[name] });
  assert.equal(runCalculate(bySource.RaceCode[0], resolveNode), "RACE");
  assert.equal(runCalculate(bySource.Code[0], resolveNode), "OPT");
  assert.equal(runCalculate(bySource.PartyId[0], resolveNode), "DEM");

  const ccd = calculates("xdp/fragments/CCDRCVContest.xdp");
  const maxSelections = ccd.find((script) => script.includes("BallotChoices[*].Candidate"));
  const rankHelper = ccd.find((script) => script.includes("ordinalSuffix"));
  const irvCode = ccd.find((script) => script.includes('resolveNode("Code")'));
  assert.ok(maxSelections && rankHelper && irvCode);
  assert.equal(
    runCalculate(maxSelections, resolveNode, () => ({ length: 4 })),
    4
  );
  assert.equal(runCalculate(irvCode, resolveNode), "OPT");
  const ranked = runCalculate(rankHelper, resolveNode, (expr) => {
    if (expr.includes("$ > 0") || expr.includes("$ >= 1")) return { length: 1 };
    return { length: 3 };
  });
  assert.equal(ranked, "Select your 2nd choice");

  for (const rel of ["xdp/fragments/RCVContest.xdp", "xdp/reference_implementation.xdp"]) {
    const matrixMax = calculates(rel).find((script) => script.includes("CandidateChoices"));
    assert.ok(matrixMax, rel);
    assert.equal(
      runCalculate(matrixMax, resolveNode, () => ({ length: 6 })),
      5
    );
  }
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
