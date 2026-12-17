import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, symlinkSync, statSync, chmodSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createStore, WRITE_SCRIPT, relativeOk, canvasFolders, parseWorktreeList, parseStatus, lineDiff, targetFor, parseTarget,
} from "../plugin.js";

const write = (root, rel, content) =>
  spawnSync("sh", ["-c", WRITE_SCRIPT, "worktree-editor-write", root, rel], { input: content, encoding: "utf8" });

function repo() {
  const root = mkdtempSync(join(tmpdir(), "wte-"));
  execFileSync("git", ["init", "-q", root]);
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src/a.txt"), "old\n");
  chmodSync(join(root, "src/a.txt"), 0o755);
  return root;
}

test("write script replaces an existing file and keeps its mode", () => {
  const root = repo();
  const r = write(root, "src/a.txt", "new\n");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readFileSync(join(root, "src/a.txt"), "utf8"), "new\n");
  assert.equal(statSync(join(root, "src/a.txt")).mode & 0o777, 0o755);
});

test("write script refuses paths outside the worktree, in .git, missing or linked", () => {
  const root = repo();
  const outside = mkdtempSync(join(tmpdir(), "wte-out-"));
  writeFileSync(join(outside, "x.txt"), "keep");
  symlinkSync(outside, join(root, "escape"));
  symlinkSync(join(outside, "x.txt"), join(root, "link.txt"));
  for (const rel of ["../x.txt", "/etc/hosts", "src/../../x.txt", ".git/config", "src/.git/x", "escape/x.txt", "link.txt", "src/new.txt", ""]) {
    const r = write(root, rel, "pwned");
    assert.notEqual(r.status, 0, `${rel} should be refused`);
  }
  assert.equal(readFileSync(join(outside, "x.txt"), "utf8"), "keep");
  assert.equal(existsSync(join(root, "src/new.txt")), false);
});

test("relativeOk", () => {
  assert.ok(relativeOk("src/a.txt"));
  for (const bad of ["", "/a", "../a", "a/../b", ".git/x", "a/.git/x", "a//b", "./a"]) assert.ok(!relativeOk(bad), bad);
});

test("targets round-trip", () => {
  const id = "243a89b2-1412-4df1-b894-253ce471a816";
  assert.deepEqual(parseTarget(targetFor(id)), { channelId: id });
  assert.equal(parseTarget("https://example.com/?channel=x"), undefined);
});

test("canvasFolders reads Buzz's workspace block", () => {
  const meta = JSON.stringify({ folders: ["~/REPOS/a", "/abs/b", "rel", "/x/../y"] });
  const c = `<!-- buzz-session-workspace:v1 ${meta} -->\n## Project folders\n<!-- /buzz-session-workspace -->\n\n`;
  assert.deepEqual(canvasFolders(c), ["~/REPOS/a", "/abs/b"]);
  assert.deepEqual(canvasFolders("## no block"), []);
});

test("parsers", () => {
  assert.deepEqual(parseWorktreeList("worktree /a\nHEAD 1\nbranch refs/heads/main\n\nworktree /b\nHEAD 2\ndetached\n"),
    [{ path: "/a", branch: "main" }, { path: "/b", detached: true }]);
  const s = parseStatus(" M a.txt\0?? b.txt\0R  new.txt\0old.txt\0");
  assert.deepEqual([...s], [["a.txt", " M"], ["b.txt", "??"], ["new.txt", "R "]]);
});

test("lineDiff", () => {
  const d = lineDiff("a\nb\nc", "a\nB\nc");
  assert.deepEqual(d.map((r) => r.kind + r.text), [" a", "+B", "-b", " c"]);
});

test("two store copies never drop each other's chats", async () => {
  const { createStore } = await import("../plugin.js");
  const mem = new Map();
  const storage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v) };
  const a = createStore(storage), b = createStore(storage);
  b.snapshot(); // b has read the empty store
  a.setWorktree("chat-a", "/a");
  b.setWorktree("chat-b", "/b");
  assert.equal(a.worktreeOf("chat-a"), "/a");
  assert.equal(a.worktreeOf("chat-b"), "/b");
  const s1 = a.snapshot();
  assert.equal(a.snapshot(), s1, "unchanged storage gives the same snapshot");
});

test("drafts persist per worktree file and clear", async () => {
  const { createStore, textHash } = await import("../plugin.js");
  const mem = new Map();
  const storage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v), removeItem: (k) => mem.delete(k) };
  const a = createStore(storage), b = createStore(storage);
  assert.ok(a.setDraft("/w", "src/a.txt", textHash("old"), "new text"));
  assert.deepEqual(b.draftFiles("/w"), ["src/a.txt"]);
  assert.deepEqual(b.draftOf("/w", "src/a.txt"), { base: textHash("old"), text: "new text" });
  b.clearDraft("/w", "src/a.txt");
  assert.deepEqual(a.draftFiles("/w"), []);
  assert.equal(a.draftOf("/w", "src/a.txt"), undefined);
  assert.notEqual(textHash("ab"), textHash("ba"));
});
