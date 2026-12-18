"use strict";

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const { stripPython } = require("../src/_secondary/clientDelivery/clientPythonSource");

test("stripPython empties comment and blank lines, keeps code, strings and coding lines", () => {
  const source = [
    "# -*- coding: utf-8 -*-",
    "# a comment",
    "",
    "def f(x):  ",
    "    # inside",
    "    s = '''",
    "# kept: inside a string",
    "",
    "    '''",
    "    return x  # trailing comment stays",
    "",
  ].join("\n");
  assert.equal(stripPython(source), [
    "# -*- coding: utf-8 -*-",
    "",
    "",
    "def f(x):",
    "",
    "    s = '''",
    "# kept: inside a string",
    "",
    "    '''",
    "    return x  # trailing comment stays",
  ].join("\n"));
});

test("stripPython is not fooled by triple quotes in comments, strings or escapes", () => {
  const source = [
    'x = 1  # see """ below',
    "y = '\"\"\"'",
    'z = "a \\"\"\" b"',
    "def f():",
    '    """Doc.',
    "",
    "    # part of the docstring",
    '    """',
    "    # a real comment",
    "    return 1",
  ].join("\n");
  assert.equal(stripPython(source), [
    'x = 1  # see """ below',
    "y = '\"\"\"'",
    'z = "a \\"\"\" b"',
    "def f():",
    '    """Doc.',
    "",
    "    # part of the docstring",
    '    """',
    "",
    "    return 1",
  ].join("\n"));
});

test("stripPython keeps a single-quoted string continued past a backslash", () => {
  const source = ['s = "one \\', '# still the string"', "# a comment"].join("\n");
  assert.equal(stripPython(source), ['s = "one \\', '# still the string"'].join("\n"));
});

test("the delivered client code means the same to Python after stripping, line for line", (t) => {
  const python = spawnSync("python3", ["--version"]);
  if (python.status !== 0) return t.skip("no python3");
  const dir = path.join(__dirname, "..", "src", "_secondary", "luCommand", "client");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lufc-strip-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  // include_attributes: line numbers must survive too, so client tracebacks still point at the source.
  const check = [
    "import ast, io, sys",
    "def tree(p): return ast.dump(ast.parse(io.open(p, encoding='utf-8').read()), include_attributes=True)",
    "sys.exit(0 if tree(sys.argv[1]) == tree(sys.argv[2]) else 1)",
  ].join("\n");
  const names = fs.readdirSync(dir).filter((file) => file.endsWith(".py"));
  const cases = names.map((name) => ({ name, text: fs.readFileSync(path.join(dir, name), "utf8") }));
  // Delivery strips the files joined together, so string state must not leak across them.
  cases.push({ name: "joined.py", text: cases.map((entry) => entry.text).join("\n") });
  for (const { name, text } of cases) {
    const original = path.join(tmp, `original-${name}`);
    const stripped = path.join(tmp, `stripped-${name}`);
    fs.writeFileSync(original, text);
    fs.writeFileSync(stripped, stripPython(text));
    const run = spawnSync("python3", ["-c", check, original, stripped]);
    assert.equal(run.status, 0, `${name}: stripped source parses differently ${String(run.stderr)}`);
  }
});

test("LU Command's login payload stays under the cap without the Corp window", () => {
  const { createClientLoginDelivery, DEFAULT_MAX_MARSHALED_BYTES } = require("../src/_secondary/clientDelivery/clientLoginDelivery");
  const { CLIENT_SOURCES, readClientSource } = require("../src/_secondary/luCommand/server");
  const delivery = createClientLoginDelivery();
  delivery.register({ id: "luCommand", serviceName: "luCommand", version: "1", readSource: readClientSource });
  const stock = Buffer.from("x".repeat(64), "ascii");
  const envelope = Buffer.concat([Buffer.from([0x74, 64, 0, 0, 0]), stock]);
  const composed = delivery.compose(envelope);
  assert.ok(composed.length > envelope.length, "the module was sent, not dropped for its size");
  assert.ok(composed.length < DEFAULT_MAX_MARSHALED_BYTES * 0.97, String(composed.length) + " of " + DEFAULT_MAX_MARSHALED_BYTES);
  assert.equal(CLIENT_SOURCES.length, 5);
  assert.equal(readClientSource().includes("def make_corp_window("), false,
    "the Corp window rides in the page chunk, not the login module");
});
