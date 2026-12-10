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

function variableStore(owner) {
  const items = [];
  return {
    nodes: {
      namedItem(name) {
        for (let i = 0; i < items.length; i++) {
          if (items[i].name === name) return items[i];
        }
        return null;
      },
      append(node) {
        items.push(node);
        if (owner) owner[node.name] = node;
      },
    },
  };
}

function checkbox(som, value) {
  const field = {
    className: "field",
    somExpression: som,
    name: som,
    presence: "visible",
    mandatory: "disabled",
    ui: { oneOfChild: { className: "checkButton" } },
    _raw: value,
    selectedIndex: value === "" || value == null ? 1 : 0,
  };
  field.variables = variableStore(field);
  field.dataNode = {
    set isNull(flag) {
      if (flag) {
        field._raw = null;
        field.selectedIndex = -1;
      }
    },
    get isNull() {
      return field._raw == null;
    },
  };
  Object.defineProperty(field, "rawValue", {
    get() {
      return field._raw;
    },
    set(next) {
      field._raw = next;
      field.selectedIndex = next === "" || next == null ? 1 : 0;
    },
  });
  return field;
}

function textField(value) {
  const field = {
    className: "field",
    presence: "visible",
    ui: { oneOfChild: { className: "textEdit" } },
    rawValue: value,
  };
  field.variables = variableStore(field);
  field.dataNode = {
    set isNull(flag) {
      if (flag) field.rawValue = null;
    },
    get isNull() {
      return field.rawValue == null;
    },
  };
  return field;
}

function childList(items) {
  return {
    length: items.length,
    item(index) {
      return items[index];
    },
  };
}

function exclusionGroup(children, min, max, resolveNode) {
  return {
    className: "subform",
    nodes: childList(children),
    vMinSelected: { value: min },
    vMaxSelected: { value: max },
    resolveNode: resolveNode || (() => null),
  };
}

function loadSelectionManager() {
  const body = scriptBodies(read("xdp/fragments/SelectionManager.xdp")).find((script) => script.includes("function makeExclusive"));
  assert.ok(body);
  const messages = [];
  const xfa = {
    host: {
      messageBox(text) {
        messages.push(text);
      },
    },
    form: {
      createNode(typeName, name) {
        return { name, typeName, value: null };
      },
    },
  };
  const api = new Function(
    "xfa",
    `${body}\nreturn { setMinAndMax, rememberPreviousValue, takePreviousValue, makeExclusive, setRecent(som) { mostRecentlyCheckedSOM = som; } };`
  )(xfa);
  api.messages = messages;
  return api;
}

test("overvote protection caps selections and keeps the previous value on the edited field", () => {
  const manager = loadSelectionManager();
  const first = checkbox("first", "true");
  const second = checkbox("second", "true");
  const third = checkbox("third", "true");
  const helper = { rawValue: "" };
  manager.makeExclusive(exclusionGroup([first, second, third], 0, 1, () => helper));
  assert.equal(first.selectedIndex, 0);
  assert.equal(second.rawValue, null);
  assert.equal(third.rawValue, null);
  assert.equal(manager.messages.some((text) => text.includes("extra choices")), true);
  assert.equal(helper.rawValue, " ");

  const edited = checkbox("edited", "2");
  manager.rememberPreviousValue(edited);
  edited.rawValue = "9";
  manager.rememberPreviousValue(edited);
  assert.equal(edited.vPreviousValue.value, "2");
  const other = checkbox("other", "true");
  manager.setRecent("edited");
  manager.makeExclusive(exclusionGroup([edited, other], 0, 1, () => helper));
  assert.equal(edited.rawValue, "2");
  assert.equal(other.rawValue, null);
  assert.notEqual(other.rawValue, "2");

  const open = checkbox("open", "");
  const undervote = { rawValue: "" };
  manager.makeExclusive(exclusionGroup([open], 0, 3, () => undervote));
  assert.equal(open.mandatory, "disabled");
  assert.equal(undervote.rawValue, "You can choose 3 more.");
  manager.makeExclusive(exclusionGroup([open], 1, 3, () => undervote));
  assert.equal(open.mandatory, "warning");
  assert.equal(undervote.rawValue, "You can choose 3 more.");

  const name = textField("Pat");
  const oval = checkbox("write-in", "true");
  const writeIn = {
    className: "subform",
    somExpression: "WriteIn",
    nodes: childList([name, oval]),
  };
  manager.makeExclusive(exclusionGroup([writeIn], 0, 0, () => null));
  assert.equal(name.rawValue, null);
  assert.equal(oval.rawValue, null);

  const limits = { variables: null };
  limits.variables = variableStore(limits);
  manager.setMinAndMax(limits, "nope", "2");
  assert.equal(limits.vMinSelected.value, 0);
  assert.equal(limits.vMaxSelected.value, 2);

  const broken = exclusionGroup([checkbox("a", "true"), checkbox("b", "true")], 0, 1, () => {
    throw new Error("detached resolveNode");
  });
  assert.doesNotThrow(() => manager.makeExclusive(broken));

  for (const rel of [
    "xdp/fragments/Contest.xdp",
    "xdp/basic.xdp",
    "xdp/reference_implementation.xdp",
  ]) {
    assert.equal(read(rel).includes('name="MinVotes"'), true, rel);
    assert.equal(read(rel).includes("setMinAndMax(this, 1"), false, rel);
  }
  assert.equal(/xfa\.host\.validationsEnabled\s*=\s*false/.test(read("xdp/reference_implementation.xdp")), false);
  assert.equal(read("xdp/fragments/Ballot.xdp").includes("SelectionManager.xdp"), true);
  assert.equal(read("xdp/basic.xdp").includes("js/selectionManager.js"), false);
  assert.equal(read("xdp/reference_implementation.xdp").includes("previouslyCheckedValue"), false);
});

test("HowToVote bindings test the contest Messages sibling", () => {
  const files = [
    "xdp/fragments/Contest.xdp",
    "xdp/basic.xdp",
    "xdp/fragments/RCVContest.xdp",
    "xdp/reference_implementation.xdp",
  ];
  for (const rel of files) {
    const refs = [];
    const re = /ref="([^"]*HowToVote[^"]*)"/g;
    let match;
    const xml = read(rel);
    while ((match = re.exec(xml))) refs.push(match[1]);
    assert.ok(refs.length > 0, rel);
    const siblingTests = refs.filter((ref) => ref.includes("Messages"));
    assert.ok(siblingTests.length > 0, rel);
    for (const ref of siblingTests) {
      assert.equal(ref.includes("Exists(Messages)"), false, `${rel} ${ref}`);
      assert.equal(ref.includes("Exists(../Messages)"), true, `${rel} ${ref}`);
    }
  }
  const contest = read("xdp/fragments/Contest.xdp");
  assert.equal(contest.includes('$.HowToVote.[Exists($) and Exists(../Messages)]'), true);
  assert.equal(contest.includes('$.HowToVote.[Exists($) and not Exists(../Messages)]'), true);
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
