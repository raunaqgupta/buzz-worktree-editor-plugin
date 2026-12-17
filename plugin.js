// Worktree editor: edit the files of a chat's git worktree from Buzz.
//
// - The chat's worktree comes from the agent (the worktree_editor_set tool),
//   the chat Canvas's project folders (with their `git worktree list`), or a
//   folder the owner picks. It is remembered per chat on this device.
// - The editor is read-only while a local agent is waiting or working in this
//   chat, or in any other chat that uses the same worktree.
// - Save writes the file through a fixed `sh` script that refuses anything
//   outside the worktree or inside `.git`. Commit & push commits only the files
//   saved here, as the owner, and pushes the branch.
// - It opens inline from its link card or the chat header button; Buzz's
//   "Move to side panel" moves it beside the chat.

export const inject = ["react", "panels", "relay", "conversation", "agents", "host"];

const ORIGIN = "https://worktree-editor.raunaq.invalid";
const STORE_KEY = "raunaq.worktree-editor:v1";
const CHANGED = "raunaq.worktree-editor:changed";
const draftKey = (path, rel) => `raunaq.worktree-editor:draft:${path}\0${rel}`;

/** A short fingerprint of a text (FNV-1a, 32-bit, with its length). */
export function textHash(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return `${text.length}:${h.toString(16)}`;
}
const MAX_EDIT_BYTES = 1024 * 1024;
const DIFF_MAX_LINES = 4000;
const CANVAS_PREFIX = "<!-- buzz-session-workspace:v1 ";
const ID = /^[0-9a-f]{64}$|^[0-9a-zA-Z-]{8,80}$/;

const FILE_ICON = ["M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z", "M14 3v5h5", "M9 13h6", "M9 17h4"];
const LOCK_ICON = ["M7 11V8a5 5 0 0 1 10 0v3", "M5 11h14v10H5z"];

export const targetFor = (channelId) => `${ORIGIN}/?channel=${encodeURIComponent(channelId)}`;
export function parseTarget(target) {
  if (typeof target !== "string" || !target.startsWith(`${ORIGIN}/?`)) return undefined;
  try {
    const channel = new URL(target).searchParams.get("channel") || "";
    return ID.test(channel) ? { channelId: channel } : undefined;
  } catch {
    return undefined;
  }
}

// ---- The write script ------------------------------------------------------
// $1 is the worktree root, $2 the file's path relative to it; the new content
// arrives on stdin. Only existing regular files can be written, through a temp
// file in the same folder and a rename, keeping the file's mode.
export const WRITE_SCRIPT = [
  "set -eu",
  'root=$1; rel=$2',
  'case "$rel" in',
  '  ""|/*|..|../*|*/..|*/../*|.git|.git/*|*/.git|*/.git/*) echo "Refused path: $rel" >&2; exit 3;;',
  "esac",
  'real_root=$(cd "$root" && pwd -P)',
  'dir=$(dirname -- "$rel"); base=$(basename -- "$rel")',
  'real_dir=$(cd "$real_root/$dir" 2>/dev/null && pwd -P) || { echo "No such folder: $dir" >&2; exit 4; }',
  'case "$real_dir/" in "$real_root"/*) ;; *) echo "Outside the worktree: $rel" >&2; exit 4;; esac',
  'case "$real_dir/" in "$real_root"/.git/*) echo "Refused path: $rel" >&2; exit 3;; esac',
  'target="$real_dir/$base"',
  'if [ -L "$target" ] || [ ! -f "$target" ]; then echo "Not an existing regular file: $rel" >&2; exit 5; fi',
  'mode=$(stat -f %Lp "$target" 2>/dev/null || stat -c %a "$target")',
  'tmp=$(mktemp "$real_dir/.worktree-editor.XXXXXX")',
  'trap \'rm -f "$tmp"\' EXIT',
  'cat > "$tmp"',
  'chmod "$mode" "$tmp"',
  'mv -f "$tmp" "$target"',
  "trap - EXIT",
].join("\n");

// ---- Small helpers ---------------------------------------------------------

export function relativeOk(rel) {
  if (typeof rel !== "string" || !rel || rel.startsWith("/") || rel.includes("\0")) return false;
  const parts = rel.split("/");
  return !parts.some((p) => p === ".." || p === "" || p === ".") && parts[0] !== ".git" && !parts.includes(".git");
}

/** Canvas project folders from Buzz's workspace block, as Changesets reads them. */
export function canvasFolders(content) {
  if (typeof content !== "string" || !content.startsWith(CANVAS_PREFIX)) return [];
  const lineEnd = content.indexOf(" -->\n");
  if (lineEnd < 0) return [];
  try {
    const raw = JSON.parse(content.slice(CANVAS_PREFIX.length, lineEnd));
    const folders = Array.isArray(raw?.folders) ? raw.folders.filter((f) => typeof f === "string") : [];
    return [...new Set(folders)].filter((f) => /^(\/|~\/)/.test(f) && !/(^|\/)\.\.(\/|$)/.test(f)).slice(0, 20);
  } catch {
    return [];
  }
}

export function parseWorktreeList(text) {
  const out = [];
  let cur;
  for (const line of String(text).split("\n")) {
    if (line.startsWith("worktree ")) { cur = { path: line.slice(9) }; out.push(cur); }
    else if (cur && line.startsWith("branch ")) cur.branch = line.slice(7).replace(/^refs\/heads\//, "");
    else if (cur && line === "bare") cur.bare = true;
    else if (cur && line === "detached") cur.detached = true;
  }
  return out.filter((w) => !w.bare);
}

/** `git status --porcelain=v1 -z` → Map of path → two-letter status. */
export function parseStatus(text) {
  const map = new Map();
  const parts = String(text).split("\0");
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (entry.length < 4) continue;
    const code = entry.slice(0, 2);
    map.set(entry.slice(3), code);
    if (code[0] === "R" || code[0] === "C") i++; // the original path follows
  }
  return map;
}

/** A line diff (LCS) of two texts: [{ kind: " " | "-" | "+", text }]. */
export function lineDiff(before, after) {
  const a = before.split("\n");
  const b = after.split("\n");
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length, endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  const x = a.slice(start, endA), y = b.slice(start, endB);
  if (x.length * y.length > DIFF_MAX_LINES * DIFF_MAX_LINES / 4) return undefined;
  const n = x.length, m = y.length;
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      dp[i][j] = x[i] === y[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const out = [];
  const ctxBefore = a.slice(Math.max(0, start - 3), start);
  ctxBefore.forEach((t, k) => out.push({ kind: " ", text: t, line: start - ctxBefore.length + k + 1 }));
  let i = 0, j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && x[i] === y[j]) { out.push({ kind: " ", text: x[i] }); i++; j++; }
    else if (j < m && (i >= n || dp[i][j + 1] >= dp[i + 1][j])) { out.push({ kind: "+", text: y[j] }); j++; }
    else { out.push({ kind: "-", text: x[i] }); i++; }
  }
  a.slice(endA, endA + 3).forEach((t) => out.push({ kind: " ", text: t }));
  return out;
}

const baseName = (p) => String(p).split("/").filter(Boolean).at(-1) || p;

// ---- Per-chat worktree store (this device) ---------------------------------

export function createStore(storage = globalThis.localStorage) {
  // Several copies of this module can run at once (an agent tool call and the
  // editor needn't share one), so every read and write goes to storage: a
  // write from a stale copy must never drop another chat's entry.
  const listeners = new Set();
  let raw, parsed = { chats: {}, saved: {} };
  const read = () => {
    let text = null;
    try { text = storage.getItem(STORE_KEY); } catch {}
    if (text === raw) return parsed;
    raw = text;
    try {
      const v = JSON.parse(text || "{}");
      const obj = (x) => (x && typeof x === "object" ? x : {});
      parsed = { chats: obj(v?.chats), saved: obj(v?.saved), drafts: obj(v?.drafts) };
    } catch {
      parsed = { chats: {}, saved: {}, drafts: {} };
    }
    return parsed;
  };
  const notify = () => listeners.forEach((l) => { try { l(); } catch (e) { console.warn(e); } });
  /** Applies `change` to what storage holds now. */
  const update = (change) => {
    const next = change(read());
    try { storage.setItem(STORE_KEY, JSON.stringify(next)); } catch {}
    notify();
    // Other copies in this window: the storage event only reaches other windows.
    try { globalThis.dispatchEvent?.(new CustomEvent(CHANGED, { detail: token })); } catch {}
  };
  const token = {};
  const onChanged = (e) => { if (e.detail !== token) notify(); };
  const onStorage = (e) => { if (e.key === STORE_KEY || e.key === null) notify(); };
  return {
    snapshot: read,
    subscribe(l) {
      listeners.add(l);
      if (listeners.size === 1) {
        globalThis.addEventListener?.("storage", onStorage);
        globalThis.addEventListener?.(CHANGED, onChanged);
      }
      return () => {
        listeners.delete(l);
        if (!listeners.size) {
          globalThis.removeEventListener?.("storage", onStorage);
          globalThis.removeEventListener?.(CHANGED, onChanged);
        }
      };
    },
    worktreeOf: (channelId) => read().chats[channelId]?.path,
    setWorktree(channelId, path) {
      update((s) => ({ ...s, chats: { ...s.chats, [channelId]: { path, at: Date.now() } } }));
    },
    clearWorktree(channelId) {
      update((s) => {
        const chats = { ...s.chats };
        delete chats[channelId];
        return { ...s, chats };
      });
    },
    /** Files saved from the editor and not yet committed, per worktree. */
    savedFiles: (path) => read().saved[path] || [],
    markSaved(path, rel) {
      update((s) => ({ ...s, saved: { ...s.saved, [path]: [...new Set([...(s.saved[path] || []), rel])] } }));
    },
    clearSaved(path, files) {
      update((s) => {
        const left = (s.saved[path] || []).filter((f) => !files.includes(f));
        const saved = { ...s.saved };
        if (left.length) saved[path] = left; else delete saved[path];
        return { ...s, saved };
      });
    },
    /** Unsaved edits, kept outside the editor so closing it, reloading Buzz or
     * the agent starting never loses them. The text is stored under its own key;
     * the index holds the hash of the file's text the edits started from. */
    draftFiles: (path) => Object.keys(read().drafts[path] || {}),
    draftOf(path, rel) {
      const base = read().drafts[path]?.[rel];
      if (typeof base !== "string") return undefined;
      let text = null;
      try { text = storage.getItem(draftKey(path, rel)); } catch {}
      return typeof text === "string" ? { base, text } : undefined;
    },
    setDraft(path, rel, base, text) {
      try { storage.setItem(draftKey(path, rel), text); } catch { return false; }
      if (read().drafts[path]?.[rel] !== base)
        update((s) => ({ ...s, drafts: { ...s.drafts, [path]: { ...(s.drafts[path] || {}), [rel]: base } } }));
      return true;
    },
    clearDraft(path, rel) {
      try { storage.removeItem?.(draftKey(path, rel)); } catch {}
      if (read().drafts[path]?.[rel] === undefined) return;
      update((s) => {
        const files = { ...(s.drafts[path] || {}) };
        delete files[rel];
        const drafts = { ...s.drafts };
        if (Object.keys(files).length) drafts[path] = files; else delete drafts[path];
        return { ...s, drafts };
      });
    },
    /** Chats on this device that use `path`. */
    chatsUsing(path) {
      return Object.entries(read().chats).filter(([, v]) => v?.path === path).map(([id]) => id);
    },
  };
}

// ---- Plugin ------------------------------------------------------------------

export function apply(ctx) {
  const React = ctx.react;
  const h = React.createElement;
  const ui = ctx.reflect.get("ui") || {};
  const store = createStore();
  const inset = "var(--space-panel-inset, 12px)";
  const muted = { color: "var(--text-secondary)", fontSize: 12, margin: 0 };
  const mono = "var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)";

  // Runs a declared process to completion: { code, stdout, stderr }.
  async function run(id, args, { input, cwd, timeoutMs = 20000 } = {}) {
    if (!ctx.host.spawn) throw new Error("This Buzz can't run processes.");
    let stdout = "", stderr = "";
    const proc = await ctx.host.spawn(id, {
      args, ...(cwd ? { cwd } : {}),
      onStdout: (d) => { stdout += d; },
      onStderr: (d) => { stderr += d; },
    });
    let timer;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => { proc.kill().catch(() => {}); resolve("timeout"); }, timeoutMs);
    });
    try {
      // A quick command can exit before its stdin is closed, and the host then
      // answers "No such process". Its exit code and output still count. A
      // write that fails while it runs ends in the timeout below.
      try { await proc.end(input ?? ""); } catch {}
      const code = await Promise.race([proc.exited, timeout]);
      if (code === "timeout") throw new Error(`${id} ${args[0] || ""} took too long`);
      return { code, stdout, stderr };
    } finally {
      clearTimeout(timer);
    }
  }
  const git = (root, args, opts) => run("git", ["-C", root, ...args], opts);
  async function gitOk(root, args, opts) {
    const r = await git(root, args, opts);
    if (r.code !== 0) throw new Error((r.stderr || r.stdout || `git ${args[0]} failed`).trim());
    return r.stdout;
  }

  /** The checkout's top folder for `path`, or an error. */
  async function topLevel(path) {
    const dir = ctx.host.resolveDirectory
      ? await ctx.host.resolveDirectory(path, { create: false })
      : path;
    const top = (await gitOk(dir, ["rev-parse", "--show-toplevel"])).trim();
    if (!top) throw new Error("Not a git checkout");
    return top;
  }

  // ---- Agent tool and instructions ---------------------------------------

  ctx.agents.addTool({
    name: "worktree_editor_set",
    description:
      "Tell the Worktree editor plugin which git worktree this conversation works in, so the owner can edit its files in Buzz while you're idle. Call it when you create or start using a worktree for a chat. Returns a link to post: it opens the editor.",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string", description: "Absolute (or ~/) path of the worktree" } },
      required: ["path"],
      additionalProperties: false,
    },
    async call(_client, context, args) {
      const channelId = context?.channel;
      if (!channelId) throw new Error("Call this from a conversation.");
      const path = typeof args?.path === "string" ? args.path.trim() : "";
      if (!path) throw new Error("path is required");
      const top = await topLevel(path);
      store.setWorktree(channelId, top);
      return `Registered ${top} for this conversation. Post this link so the owner can open the editor: ${targetFor(channelId)}`;
    },
  });
  ctx.agents.addInstructions({
    id: "worktree-editor",
    text: "When you create or start using a git worktree for a conversation, call worktree_editor_set with its path once, so the owner can edit its files in Buzz. Before committing, include any files the owner changed there.",
  });

  // ---- Hooks -----------------------------------------------------------------

  const useRelay = () => React.useSyncExternalStore(ctx.relay.subscribe, ctx.relay.snapshot);
  const useStore = () => React.useSyncExternalStore(store.subscribe, store.snapshot);

  /** Agents waiting or working in this chat or another chat on the same worktree. */
  function useAgentBusy(session, channelId, path) {
    const activity = session?.agentActivity;
    React.useEffect(() => (activity?.activate ? activity.activate() : undefined), [activity]);
    const subscribe = React.useCallback((l) => (activity?.subscribe ? activity.subscribe(l) : () => {}), [activity]);
    const read = React.useCallback(() => {
      if (!activity?.snapshot) return "";
      const chats = new Set([channelId, ...(path ? store.chatsUsing(path) : [])]);
      const rows = (activity.snapshot().local || []).filter(
        (w) => chats.has(w.channelId) && (w.state === "waiting" || w.state === "working"));
      return rows.map((w) => `${w.agent}:${w.channelId}:${w.state}`).sort().join("|");
    }, [activity, channelId, path]);
    const key = React.useSyncExternalStore(subscribe, read);
    return {
      busy: !!key,
      here: key.split("|").some((r) => r && r.split(":")[1] === channelId),
      check: read,
    };
  }

  function Icon({ paths, size = 16 }) {
    const rem = `${size / 16}rem`;
    return h("svg", { width: rem, height: rem, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor",
      strokeWidth: 2, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": "true", focusable: "false" },
      paths.map((d) => h("path", { key: d, d })));
  }
  const Btn = (props, label) => ui.Button
    ? h(ui.Button, { size: "sm", ...props }, label)
    : h("button", { type: "button", ...props }, label);

  // ---- Choosing a worktree ---------------------------------------------------

  function useCandidates(session, channelId, current) {
    const [list, setList] = React.useState({ loading: true, items: [] });
    React.useEffect(() => {
      let live = true;
      (async () => {
        let folders = [];
        try {
          if (session?.canvas?.available) {
            const head = await session.canvas.read(channelId);
            folders = canvasFolders(head?.content);
          }
        } catch {}
        const found = [];
        // The current worktree's siblings first, then the Canvas's folders.
        if (current) folders = [current, ...folders];
        for (const folder of folders) {
          try {
            const top = await topLevel(folder);
            for (const w of parseWorktreeList(await gitOk(top, ["worktree", "list", "--porcelain"])))
              if (!found.some((f) => f.path === w.path)) found.push(w);
          } catch {}
        }
        if (live) setList({ loading: false, items: found });
      })();
      return () => { live = false; };
    }, [session, channelId, current]);
    return list;
  }

  function Chooser({ session, channelId, current, onDone }) {
    const cands = useCandidates(session, channelId, current);
    const [path, setPath] = React.useState("");
    const [error, setError] = React.useState("");
    const choose = async (p) => {
      setError("");
      try { store.setWorktree(channelId, await topLevel(p)); onDone?.(); }
      catch (e) { setError(String(e?.message || e)); }
    };
    return h("div", { style: { padding: inset, display: "grid", gap: 12 } },
      h("div", { style: { display: "flex", alignItems: "center", gap: 8 } },
        h("p", { style: { margin: 0, flex: 1 } }, "Which worktree does this chat work in?"),
        current && onDone ? Btn({ variant: "ghost", onClick: onDone }, "Cancel") : null),
      h("p", { style: muted }, "The chat's agent can set it with the worktree_editor_set tool. Or pick one here."),
      cands.loading ? h("p", { style: muted }, "Looking at the chat's project folders…")
        : cands.items.length ? h("div", { style: { display: "grid", gap: 4 } },
          cands.items.map((w) => h("button", {
            key: w.path, type: "button", onClick: () => choose(w.path), "aria-current": w.path === current || undefined,
            style: { textAlign: "left", padding: "6px 8px", borderRadius: 6, border: "1px solid var(--border-subtle, transparent)", background: "transparent", cursor: "pointer" },
          }, h("div", { style: { fontWeight: 600 } }, w.branch || (w.detached ? "detached" : baseName(w.path)), w.path === current ? " (current)" : ""),
            h("div", { style: { ...muted, fontFamily: mono } }, w.path))))
        : null,
      h("form", { style: { display: "flex", gap: 6 }, onSubmit: (e) => { e.preventDefault(); if (path.trim()) choose(path.trim()); } },
        h("input", { value: path, onChange: (e) => setPath(e.target.value), placeholder: "~/path/to/worktree",
          "aria-label": "Worktree folder", style: { flex: 1, minWidth: 0, fontFamily: mono } }),
        Btn({ type: "submit", disabled: !path.trim() }, "Use folder")),
      error ? h("p", { role: "alert", style: { ...muted, color: "var(--text-danger, #c33)" } }, error) : null);
  }

  // ---- The editor ------------------------------------------------------------

  function useFiles(root, nonce) {
    const [state, setState] = React.useState({ loading: true, files: [], status: new Map(), branch: "", error: "" });
    React.useEffect(() => {
      let live = true;
      (async () => {
        try {
          const [listed, status, branch] = await Promise.all([
            gitOk(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]),
            gitOk(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]),
            git(root, ["rev-parse", "--abbrev-ref", "HEAD"]).then((r) => r.stdout.trim()),
          ]);
          const files = [...new Set(listed.split("\0").filter(Boolean))].sort();
          if (live) setState({ loading: false, files, status: parseStatus(status), branch, error: "" });
        } catch (e) {
          if (live) setState((s) => ({ ...s, loading: false, error: String(e?.message || e) }));
        }
      })();
      return () => { live = false; };
    }, [root, nonce]);
    return state;
  }

  async function readText(root, rel) {
    const bytes = await ctx.host.readFile(`${root}/${rel}`);
    if (bytes.length > MAX_EDIT_BYTES) throw new Error("This file is over 1 MB, too large to edit here.");
    if (bytes.includes(0)) throw new Error("This looks like a binary file.");
    try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
    catch { throw new Error("This file isn't UTF-8 text."); }
  }

  function Diff({ rows }) {
    if (!rows) return h("p", { style: muted }, "Too many changed lines to show a diff.");
    return h("pre", { style: { margin: 0, fontFamily: mono, fontSize: 12, overflow: "auto", flex: 1, minHeight: 0 } },
      rows.map((r, i) => h("div", { key: i, style: {
        whiteSpace: "pre",
        background: r.kind === "+" ? "var(--background-success-subtle, rgba(46,160,67,.15))"
          : r.kind === "-" ? "var(--background-danger-subtle, rgba(248,81,73,.15))" : "transparent",
      } }, `${r.kind} ${r.text}`)));
  }

  function FileEditor({ root, rel, locked, lockCheck, onBack, onSaved }) {
    // doc.text is the file as last read from disk; text is what's in the editor.
    const [doc, setDoc] = React.useState({ loading: true });
    const [text, setText] = React.useState("");
    const [view, setView] = React.useState("edit");
    const [msg, setMsg] = React.useState("");
    const [saving, setSaving] = React.useState(false);
    React.useEffect(() => {
      let live = true;
      setDoc({ loading: true }); setMsg(""); setView("edit");
      readText(root, rel).then(
        (t) => {
          if (!live) return;
          const draft = store.draftOf(root, rel);
          if (!draft) { setDoc({ text: t }); setText(t); return; }
          setText(draft.text);
          const conflict = draft.base !== textHash(t);
          setDoc({ text: t, conflict });
          setMsg(conflict
            ? "This file changed on disk after you started editing it. Changes compares your edits with the file as it is now."
            : "Restored your unsaved edits.");
        },
        (e) => { if (live) setDoc({ error: String(e?.message || e) }); });
      return () => { live = false; };
    }, [root, rel]);
    const dirty = doc.text !== undefined && text !== doc.text;

    // Keep unsaved edits in storage as they're typed, so nothing is lost when
    // the editor closes, Buzz reloads or the agent starts.
    const pending = React.useRef(null);
    const flush = React.useCallback(() => {
      const p = pending.current;
      pending.current = null;
      if (!p) return;
      if (p.text === p.disk) store.clearDraft(root, rel);
      else if (!store.setDraft(root, rel, p.base, p.text))
        setMsg("Couldn't keep a copy of your edits on this device: save them soon.");
    }, [root, rel]);
    React.useEffect(() => {
      if (doc.text === undefined) return;
      const base = doc.conflict ? store.draftOf(root, rel)?.base ?? textHash(doc.text) : textHash(doc.text);
      pending.current = { text, disk: doc.text, base };
      const t = setTimeout(flush, 300);
      return () => clearTimeout(t);
    }, [text, doc, flush]);
    React.useEffect(() => flush, [flush]);

    const diff = React.useMemo(() => (view === "diff" && dirty ? lineDiff(doc.text, text) : null), [view, dirty, doc.text, text]);

    const discard = () => { pending.current = null; store.clearDraft(root, rel); setText(doc.text); setDoc({ text: doc.text }); setView("edit"); setMsg(""); };
    const keepMine = () => { setDoc({ text: doc.text }); setMsg("Your edits now apply to the file as it is on disk. Check Changes, then Save."); };

    const save = async () => {
      if (!dirty || saving || doc.conflict) return;
      if (lockCheck()) { setMsg("The agent started working. Your edits are kept; save once it's done."); return; }
      setSaving(true); setMsg("");
      try {
        // Refuse to overwrite a change made on disk since the file was read.
        const onDisk = await readText(root, rel);
        if (onDisk !== doc.text) {
          setDoc({ text: onDisk, conflict: true });
          setMsg("This file changed on disk since you opened it. Changes compares your edits with it as it is now.");
          return;
        }
        const r = await run("sh", ["-c", WRITE_SCRIPT, "worktree-editor-write", root, rel], { input: text });
        if (r.code !== 0) throw new Error(r.stderr.trim() || "Save failed");
        pending.current = null;
        store.clearDraft(root, rel);
        setDoc({ text }); store.markSaved(root, rel); setMsg("Saved."); onSaved();
      } catch (e) {
        setMsg(String(e?.message || e));
      } finally {
        setSaving(false);
      }
    };

    const onKeyDown = (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "s") { e.preventDefault(); if (!locked) save(); }
    };

    return h("div", { style: { display: "flex", flexDirection: "column", flex: 1, minHeight: 0, gap: 8, padding: `8px ${inset}` } },
      h("div", { style: { display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" } },
        Btn({ variant: "ghost", onClick: () => { flush(); onBack(); } }, "← Files"),
        h("code", { style: { flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontSize: 12 }, title: rel }, rel, dirty ? " •" : ""),
        dirty ? Btn({ variant: "ghost", onClick: () => setView(view === "diff" ? "edit" : "diff") }, view === "diff" ? "Edit" : "Changes") : null,
        dirty ? Btn({ variant: "ghost", onClick: discard }, "Revert") : null,
        Btn({ onClick: save, disabled: locked || !dirty || saving || !!doc.conflict }, saving ? "Saving…" : "Save")),
      msg ? h("p", { role: "status", style: muted }, msg) : null,
      doc.conflict ? h("div", { style: { display: "flex", gap: 6, flexWrap: "wrap" } },
        Btn({ onClick: keepMine }, "Keep my edits"),
        Btn({ variant: "ghost", onClick: discard }, "Use the file on disk")) : null,
      doc.loading ? h("p", { style: muted }, "Loading…")
        : doc.error ? h("p", { style: muted }, doc.error)
        : view === "diff" && dirty ? h(Diff, { rows: diff })
        : h("textarea", {
          value: text, readOnly: locked, spellCheck: false, onKeyDown,
          onChange: (e) => setText(e.target.value), "aria-label": `Contents of ${rel}`,
          style: { flex: 1, minHeight: 240, width: "100%", boxSizing: "border-box", resize: "none",
            fontFamily: mono, fontSize: 12, lineHeight: 1.5, tabSize: 2, padding: 8,
            borderRadius: 6, border: "1px solid var(--border-subtle, rgba(127,127,127,.3))",
            background: locked ? "var(--background-subtle, transparent)" : "var(--background-default, transparent)",
            color: "inherit" },
        }));
  }

  function CommitBar({ root, branch, locked, lockCheck, onDone }) {
    useStore();
    const saved = store.savedFiles(root);
    const [message, setMessage] = React.useState("");
    const [busy, setBusy] = React.useState(false);
    const [msg, setMsg] = React.useState("");
    if (!saved.length && !msg) return null;
    const commit = async () => {
      if (lockCheck()) { setMsg("The agent started working. Commit once it's done."); return; }
      setBusy(true); setMsg("");
      try {
        // Only files that still differ from HEAD are committed.
        const changed = parseStatus(await gitOk(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--", ...saved]));
        const files = saved.filter((f) => changed.has(f));
        if (!files.length) { store.clearSaved(root, saved); setMsg("Nothing left to commit: your saved files match the branch."); return; }
        const text = message.trim() || (files.length === 1 ? `Edit ${files[0]}` : `Edit ${files.length} files`);
        await gitOk(root, ["add", "--", ...files]);
        await gitOk(root, ["commit", "-m", text, "--only", "--", ...files]);
        const upstream = await git(root, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]);
        const push = upstream.code === 0
          ? await git(root, ["push"], { timeoutMs: 60000 })
          : await git(root, ["push", "-u", "origin", "HEAD"], { timeoutMs: 60000 });
        store.clearSaved(root, files);
        setMessage("");
        setMsg(push.code === 0 ? `Committed and pushed ${files.length} file${files.length === 1 ? "" : "s"} to ${branch}.`
          : `Committed, but the push failed: ${(push.stderr || push.stdout).trim()}`);
        onDone();
      } catch (e) {
        setMsg(String(e?.message || e));
      } finally {
        setBusy(false);
      }
    };
    return h("div", { style: { display: "grid", gap: 6, padding: `8px ${inset}`, borderTop: "1px solid var(--border-subtle, rgba(127,127,127,.2))" } },
      saved.length ? h("p", { style: muted }, `Saved here, not committed: ${saved.join(", ")}`) : null,
      saved.length ? h("div", { style: { display: "flex", gap: 6 } },
        h("input", { value: message, onChange: (e) => setMessage(e.target.value), placeholder: "Commit message",
          "aria-label": "Commit message", style: { flex: 1, minWidth: 0 } }),
        Btn({ onClick: commit, disabled: locked || busy }, busy ? "Pushing…" : "Commit & push")) : null,
      msg ? h("p", { role: "status", style: muted }, msg) : null);
  }

  function FileList({ files, status, saved, drafts, onOpen }) {
    const [q, setQ] = React.useState("");
    const [changedOnly, setChangedOnly] = React.useState(false);
    const shown = React.useMemo(() => {
      const query = q.trim().toLowerCase();
      return files.filter((f) => (!changedOnly || status.has(f)) && (!query || f.toLowerCase().includes(query)));
    }, [files, status, q, changedOnly]);
    const changedCount = files.filter((f) => status.has(f)).length;
    return h("div", { style: { display: "flex", flexDirection: "column", flex: 1, minHeight: 0 } },
      h("div", { style: { display: "flex", gap: 6, alignItems: "center", padding: `8px ${inset}` } },
        h("div", { style: { flex: 1, minWidth: 0 } }, ui.SearchField
          ? h(ui.SearchField, { value: q, onValueChange: setQ, variant: "compact", label: "Filter files", placeholder: "Filter files…" })
          : h("input", { value: q, onChange: (e) => setQ(e.target.value), placeholder: "Filter files…", style: { width: "100%" } })),
        Btn({ variant: changedOnly ? "secondary" : "ghost", onClick: () => setChangedOnly(!changedOnly), "aria-pressed": changedOnly },
          `Changed (${changedCount})`)),
      h("div", { style: { flex: 1, minHeight: 0, overflowY: "auto", padding: `0 ${inset} 8px` } },
        shown.length ? shown.slice(0, 2000).map((f) => {
          const code = status.get(f);
          return h("button", {
            key: f, type: "button", onClick: () => onOpen(f), title: f,
            style: { display: "flex", width: "100%", alignItems: "center", gap: 6, padding: "3px 4px", border: 0,
              background: "transparent", color: "inherit", textAlign: "left", cursor: "pointer", borderRadius: 4, fontSize: 13 },
          },
          h("span", { style: { width: 18, flex: "none", fontFamily: mono, fontSize: 11, color: code ? "var(--text-warning, #b80)" : "transparent" } }, code ? code.trim() || "M" : "·"),
          h("span", { style: { flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontFamily: mono, fontSize: 12 } }, f),
          drafts.includes(f) ? h("span", { style: { ...muted, color: "var(--text-warning, #b80)" } }, "unsaved")
            : saved.includes(f) ? h("span", { style: muted }, "saved") : null);
        }) : h("p", { style: muted }, files.length ? "No files match." : "No files."),
        shown.length > 2000 ? h("p", { style: muted }, `Showing 2,000 of ${shown.length}. Filter to find more.`) : null));
  }

  function Editor({ session, channelId, root, onChange }) {
    const [nonce, setNonce] = React.useState(0);
    const refresh = () => setNonce((n) => n + 1);
    const files = useFiles(root, nonce);
    const agent = useAgentBusy(session, channelId, root);
    const [open, setOpen] = React.useState(null);
    useStore();
    const saved = store.savedFiles(root);
    // Re-read the tree when the agent finishes, since it may have changed files.
    const was = React.useRef(agent.busy);
    React.useEffect(() => { if (was.current && !agent.busy) refresh(); was.current = agent.busy; }, [agent.busy]);

    const lockText = agent.here ? "The agent is working in this chat. Editing unlocks when it's done."
      : "An agent is working in another chat that uses this worktree. Editing unlocks when it's done.";

    return h("div", { style: { display: "flex", flexDirection: "column", height: "100%", minHeight: 0 } },
      h("div", { style: { display: "flex", alignItems: "center", gap: 8, padding: `8px ${inset} 0` } },
        h("div", { style: { flex: 1, minWidth: 0 } },
          h("div", { style: { fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, files.branch || baseName(root)),
          h("div", { style: { ...muted, fontFamily: mono, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }, title: root }, root)),
        agent.busy
          ? (ui.Badge ? h(ui.Badge, { tone: "warning" }, "Agent working") : h("span", { style: muted }, "Agent working"))
          : (ui.Badge ? h(ui.Badge, { tone: "success" }, "Editable") : null),
        Btn({ variant: "ghost", onClick: refresh, "aria-label": "Reload files" }, "Reload"),
        Btn({ variant: "ghost", onClick: onChange }, "Change")),
      agent.busy ? h("p", { role: "status", style: { ...muted, display: "flex", gap: 6, alignItems: "center", padding: `6px ${inset} 0` } },
        h(Icon, { paths: LOCK_ICON, size: 14 }), lockText) : null,
      files.error ? h("p", { role: "alert", style: { ...muted, padding: `8px ${inset}` } }, files.error)
        : files.loading ? h("p", { style: { ...muted, padding: `8px ${inset}` } }, "Reading the worktree…")
        : open ? h(FileEditor, { key: open, root, rel: open, locked: agent.busy, lockCheck: agent.check,
          onBack: () => setOpen(null), onSaved: refresh })
        : h(FileList, { files: files.files, status: files.status, saved, drafts: store.draftFiles(root), onOpen: (f) => relativeOk(f) && setOpen(f) }),
      h(CommitBar, { root, branch: files.branch, locked: agent.busy, lockCheck: agent.check, onDone: refresh }));
  }

  function Panel({ target, channelContext, context }) {
    const state = useRelay();
    useStore();
    const [choosing, setChoosing] = React.useState(false);
    const channelId = parseTarget(target)?.channelId || channelContext?.channelId || context?.channelId;
    if (ctx.panels.useTabTitle) ctx.panels.useTabTitle("Worktree editor", h(Icon, { paths: FILE_ICON, size: 14 }));
    const session = state?.status === "ready" ? state.session : undefined;
    if (!channelId || !session)
      return h("div", { role: "status", style: { padding: inset } }, h("p", { style: muted }, "The editor comes back once Buzz is connected."));
    if (!ctx.host.spawn || !ctx.host.readFile)
      return h("div", { style: { padding: inset } }, h("p", { style: muted }, "The worktree editor needs the Buzz desktop app."));
    const root = store.worktreeOf(channelId);
    // Change keeps the current worktree until another is picked.
    return root && !choosing
      ? h(Editor, { key: `${channelId}:${root}`, session, channelId, root, onChange: () => setChoosing(true) })
      : h(Chooser, { session, channelId, current: root, onDone: () => setChoosing(false) });
  }

  ctx.panels.register({
    id: "editor",
    title: "Worktree editor",
    matches: (url) => !!parseTarget(url),
    tabIcon: () => h(Icon, { paths: FILE_ICON, size: 14 }),
    channelLauncher: function Launcher({ context, pressed, toggle }) {
      const props = {
        "aria-label": "Worktree editor", title: "Edit worktree files", "aria-expanded": !!pressed,
        onClick: () => toggle(targetFor(context.channelId)),
      };
      return ui.IconButton
        ? h(ui.IconButton, { icon: h(Icon, { paths: FILE_ICON }), ...props })
        : h("button", { type: "button", ...props }, h(Icon, { paths: FILE_ICON }));
    },
    channelPlacement: "tab",
    keepOpen: true,
    component: Panel,
  });

  // ---- Unsaved edits hold back prompts ------------------------------------
  // A prompt sent while the chat's worktree has unsaved edits would start the
  // agent on files without them, and lock the editor. Refuse it instead; the
  // draft stays in the composer.
  ctx.conversation.registerSendGate({
    id: "unsaved-edits",
    hold(message) {
      const root = store.worktreeOf(message.channelId);
      const files = root ? store.draftFiles(root) : [];
      if (!files.length) return false;
      const names = files.length <= 3 ? files.join(", ") : `${files.slice(0, 3).join(", ")} and ${files.length - 3} more`;
      return { refuse: `You have unsaved edits in the Worktree editor (${names}). Save or revert them first, so the agent works with them.` };
    },
  });

  // ---- Link card -------------------------------------------------------------

  function Card({ url, open, dismiss, report }) {
    const state = useRelay();
    useStore();
    const channelId = parseTarget(url)?.channelId;
    const root = channelId && store.worktreeOf(channelId);
    const session = state?.status === "ready" ? state.session : undefined;
    const agent = useAgentBusy(session, channelId, root);
    React.useEffect(() => { report?.("found"); }, [report]);
    const SmallCard = ctx.conversation.ui?.SmallCard;
    const title = root ? `Edit files · ${baseName(root)}` : "Edit worktree files";
    const caption = root || "Choose this chat's worktree";
    const status = agent.busy ? "Agent working" : "Editable";
    if (SmallCard)
      return h(SmallCard, { url, open, dismiss, title, caption, status, statusTone: agent.busy ? "warning" : "success",
        icon: h(Icon, { paths: FILE_ICON, size: 20 }) });
    return h("button", { type: "button", onClick: open, className: "ui-card", style: { width: "100%", height: "100%", textAlign: "left", padding: 8 } },
      h("div", { style: { fontWeight: 600 } }, title), h("div", { style: muted }, `${caption} · ${status}`));
  }

  ctx.conversation.registerLinkPreview({
    id: "editor-link",
    title: "Worktree editor",
    matches: (url) => !!parseTarget(url),
    rail: true,
    component: Card,
  });
}
