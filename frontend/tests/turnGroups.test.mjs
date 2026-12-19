import assert from "node:assert/strict";
import test from "node:test";
import { buildTranscriptRows, isTurnFoldRow } from "../src/features/chat/turnGroups.ts";

let seq = 0;
const base = (key, ts = "2026-12-20T00:00:00Z") => ({ key, seq: ++seq, ts, uuid: null });
const user = (key, text, origin = null) => ({ ...base(key), kind: "user", text, images: [], origin });
const assistant = (key, blocks, extra = {}) => ({
  ...base(key), kind: "assistant", msgId: key, model: "claude-opus-5-5", synthetic: false, blocks, stopReason: null, ...extra,
});
const tool = (id, name = "Read", isError = false) => ({
  type: "tool", id, name, input: { file_path: `/tmp/${id}` },
  result: { text: isError ? "boom" : "ok", truncated: false, isError, images: [] },
});
const thinking = (text = "想一下") => ({ type: "thinking", text, redacted: false });
const text = (t) => ({ type: "text", text: t });
const notice = (key, level = "warning", t = "注意") => ({ ...base(key), kind: "notice", subtype: null, level, text: t });

test("plain Q&A turns without tools or thinking stay unfolded", () => {
  const items = [user("u1", "你好"), assistant("a1", [text("你好！")])];
  const rows = buildTranscriptRows(items, false);
  assert.deepEqual(rows.map((r) => r.key), ["u1", "a1"]);
  assert.ok(rows.every((r) => !isTurnFoldRow(r)));
});

test("completed turn folds thinking, tools and intermediate text, keeping prompt and final answer visible", () => {
  const items = [
    user("u1", "修 bug"),
    assistant("a1", [thinking(), text("我先看看"), tool("t1", "Read")]),
    assistant("a2", [tool("t2", "Edit")]),
    assistant("a3", [thinking("总结"), text("已经修好了")]),
  ];
  const rows = buildTranscriptRows(items, false);
  assert.equal(rows.length, 3);
  assert.equal(rows[0].key, "u1");
  assert.ok(isTurnFoldRow(rows[1]));
  assert.equal(rows[1].key, "fold:u1");
  assert.equal(rows[1].active, false);
  assert.equal(rows[1].toolCount, 2);
  assert.equal(rows[1].stepCount, 3); // 2 thinking + 1 intermediate text
  assert.equal(rows[1].hasError, false);
  assert.deepEqual(rows[1].details.map((d) => d.key), ["a1", "a2", "a3"]);
  assert.equal(rows[2].key, "a3");
  assert.deepEqual(rows[2].blocks, [text("已经修好了")]);
});

test("single assistant item mixing progress text, tool call and final answer splits cleanly", () => {
  const items = [
    user("u1", "查一下"),
    assistant("a1", [text("先读文件"), tool("t1"), text("文件里是 X")], { modelNote: "claude-sonnet-5" }),
  ];
  const rows = buildTranscriptRows(items, false);
  assert.equal(rows.length, 3);
  const fold = rows[1];
  assert.ok(isTurnFoldRow(fold));
  assert.equal(fold.toolCount, 1);
  assert.equal(fold.stepCount, 1);
  assert.deepEqual(fold.details[0].blocks, [text("先读文件"), tool("t1")]);
  assert.equal(fold.details[0].modelNote, undefined);
  assert.equal(rows[2].key, "a1");
  assert.deepEqual(rows[2].blocks, [text("文件里是 X")]);
  assert.equal(rows[2].modelNote, "claude-sonnet-5");
});

test("only the newest turn is active while running, and historical turns stay inactive", () => {
  const items = [
    user("u1", "第一轮"),
    assistant("a1", [tool("t1"), text("答 1")]),
    user("u2", "第二轮"),
    assistant("a2", [tool("t2"), text("答 2")]),
  ];
  const running = buildTranscriptRows(items, true);
  const folds = running.filter(isTurnFoldRow);
  assert.deepEqual(folds.map((f) => [f.key, f.active]), [["fold:u1", false], ["fold:u2", true]]);
  const idle = buildTranscriptRows(items, false);
  assert.ok(idle.filter(isTurnFoldRow).every((f) => !f.active));
});

test("synthetic errors, notices and interruptions never fold away; tool errors are flagged", () => {
  const items = [
    user("u1", "跑命令"),
    assistant("a1", [tool("t1", "Bash", true), text("重试一下")]),
    assistant("a2", [tool("t2", "Bash")]),
    notice("n1", "error", "命令失败"),
    assistant("a3", [text("API Error: overloaded")], { synthetic: true, isError: true }),
    { ...base("i1"), kind: "interrupted" },
  ];
  const rows = buildTranscriptRows(items, false);
  assert.equal(rows.length, 5);
  const fold = rows[1];
  assert.ok(isTurnFoldRow(fold));
  assert.equal(fold.hasError, true);
  assert.deepEqual(fold.details.map((d) => d.key), ["a1", "a2"]);
  assert.deepEqual(rows.slice(2).map((r) => r.key), ["n1", "a3", "i1"]);
});

test("command and bash items start turns; prelude items are preserved", () => {
  const items = [
    notice("n0", "info", "已交接"),
    { ...base("c1"), kind: "command", name: "/compact", args: "" },
    { ...base("o1"), kind: "output", text: "已压缩", isError: false },
    { ...base("b1"), kind: "bash", command: "ls", stdout: "a.txt", stderr: "" },
    assistant("a1", [thinking(), text("看到了 a.txt")]),
  ];
  const rows = buildTranscriptRows(items, false);
  assert.deepEqual(rows.map((r) => r.key), ["n0", "c1", "o1", "b1", "fold:b1", "a1"]);
});

test("row keys stay stable when older history is prepended and new items stream in", () => {
  const later = [user("u2", "后一轮"), assistant("a2", [tool("t2"), text("答 2")])];
  const before = buildTranscriptRows(later, false);
  const withOlder = buildTranscriptRows([user("u1", "前一轮"), assistant("a1", [tool("t1"), text("答 1")]), ...later], false);
  for (const row of before) {
    const match = withOlder.find((r) => r.key === row.key);
    assert.ok(match, `missing stable key ${row.key}`);
  }
  const streaming = buildTranscriptRows([...later, assistant("a3", [thinking(), tool("t3")])], true);
  const lastFold = streaming.filter(isTurnFoldRow).at(-1);
  assert.equal(lastFold.key, "fold:u2");
  assert.equal(lastFold.active, true);
  assert.equal(lastFold.toolCount, 2);
});

test("queued mid-turn user message stays visible without splitting the active turn, then folds on completion", () => {
  const runningItems = [
    user("u1", "第一轮：跑检查"),
    assistant("a1", [tool("t1", "Bash")]),
    { ...user("u2", "运行中补充：顺便看日志"), queued: true },
    assistant("a2", [tool("t2", "Read")]),
  ];
  const running = buildTranscriptRows(runningItems, true);
  assert.deepEqual(running.map((r) => r.key), ["u1", "fold:u1", "u2"]);
  const activeFold = running[1];
  assert.ok(isTurnFoldRow(activeFold));
  assert.equal(activeFold.active, true, "queued prompt does not steal active state from the running turn");
  assert.equal(activeFold.toolCount, 2);
  assert.deepEqual(activeFold.details.map((d) => d.key), ["a1", "a2"]);
  assert.equal(running[2].queued, true, "queued user message itself is never folded");

  const finished = buildTranscriptRows([...runningItems, assistant("a3", [text("检查和日志都没问题")])], false);
  assert.deepEqual(finished.map((r) => r.key), ["u1", "fold:u1", "u2", "a3"]);
  assert.equal(finished[1].active, false, "completed turn with queued insertion defaults to folded");
  assert.deepEqual(finished[3].blocks, [text("检查和日志都没问题")]);
});

test("isolated queued prompt at the head anchors a fallback segment until an earlier prompt is prepended", () => {
  const headPage = [
    { ...user("u2", "运行中插入"), queued: true },
    assistant("a2", [tool("t2"), text("后半段答复")]),
  ];
  const alone = buildTranscriptRows(headPage, true);
  assert.deepEqual(alone.map((r) => r.key), ["u2", "fold:u2", "a2"]);
  assert.equal(alone[1].active, true);

  const withPrelude = buildTranscriptRows([notice("n0", "info", "已交接"), ...headPage], true);
  assert.deepEqual(withPrelude.map((r) => r.key), ["n0", "u2", "fold:u2", "a2"]);

  const prepended = buildTranscriptRows([
    user("u1", "真正的轮次起点"),
    assistant("a1", [thinking(), text("前半段过程")]),
    ...headPage,
  ], true);
  assert.deepEqual(prepended.map((r) => r.key), ["u1", "fold:u1", "u2", "a2"]);
  assert.equal(prepended[1].toolCount, 1);
  assert.equal(prepended[1].active, true);
});
