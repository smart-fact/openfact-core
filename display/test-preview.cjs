const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const html = fs.readFileSync(
  process.argv[2] || __dirname + "/preview.html",
  "utf8",
);
const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
const nodes = Object.fromEntries(
  [...html.matchAll(/ id="([^"]+)"/g)].map((m) => [m[1], {}]),
);
let now = 0,
  timer;
nodes.paper.getContext = () => ({ fillText() {}, fillRect() {} });
nodes.paper.setAttribute = (key, value) => (nodes.paper[key] = value);
const document = {
  getElementById: (id) => nodes[id],
  querySelector: () => ({}),
  querySelectorAll: () =>
    Array.from({ length: +nodes.count.value }, () => ({
      children: Array.from({ length: 64 }, () => ({ style: {} })),
    })),
};
const context = vm.createContext({
  document,
  URLSearchParams,
  location: { search: "?station=box" },
  Date: { now: () => now },
  setInterval(fn) {
    timer = fn;
  },
});
const run = (source) => vm.runInContext(source, context);
run(script);
function advance(ms) {
  now += ms;
  timer();
}
assert.equal(nodes.mode.value, "Box station");
for (const [grams, expected] of [
  [80, "11 parts"],
  [-80, "12 parts"],
  [24, "count withheld"],
  [0, "12 parts"],
  [960, "Target reached"],
  [80, "Over target"],
]) {
  run("weigh(" + grams + ")");
  assert.match(nodes.msg.textContent, /Settling/);
  advance(1700);
  assert(nodes.msg.textContent.includes(expected));
}
nodes.mode.value = "Clipboard dock";
nodes.mode.onchange();
for (const orientation of ["Landscape", "Portrait"])
  for (const count of [1, 3]) {
    nodes.layout.value = orientation;
    nodes.count.value = String(count);
    nodes.layout.onchange();
    assert.equal(nodes.paper.width, orientation === "Landscape" ? 296 : 128);
    for (const result of ["Ready", "Hold", "Check", "Offline"])
      for (let bay = 0; bay < 3; bay++) {
        nodes.status.value = result;
        run("insert(" + bay + ")");
        advance(100);
        assert.match(nodes.msg.textContent, /Checking/);
        advance(2100);
        assert.equal(run("detail"), true);
        assert.equal(run("states[" + bay + "]"), result);
        advance(6000);
        assert.equal(nodes.msg.textContent, "Overview restored");
      }
  }
console.log("Passed 48 dock transitions and six box readings");
