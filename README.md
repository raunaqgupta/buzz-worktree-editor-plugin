# Worktree editor (Buzz plugin)

Edit the files of a chat's git worktree from inside Buzz, as part of that chat's branch and pull request, while its agent isn't working.

## What it does

- **A file list and editor for the chat's worktree.** Files come from `git ls-files` (tracked plus untracked, not ignored), with changed files marked. Filter them, or show changed files only. Open a text file to edit it in a plain-text editor. **Changes** shows a diff of your unsaved edits, and **Revert** drops them. Files over 1 MB, binary files and non-UTF-8 files are read-only.
- **Locked while the agent works.** The editor is read-only while a local agent is waiting or working in the chat, or in any other chat on this device that uses the same worktree. Save and Commit & push check again just before they run.
- **Unsaved edits are kept.** They're stored on this device as you type, so closing the editor, reloading Buzz or the agent starting doesn't lose them; files with unsaved edits are marked in the list. While the chat's worktree has unsaved edits, sending a message in the chat is refused (your draft stays in the composer) until you save or revert them, so the agent never starts without them. If the file changed on disk meanwhile, the editor says so: **Keep my edits** applies them to the new file (check **Changes** first), **Use the file on disk** drops them.
- **Save** writes the file in the worktree, and refuses if the file changed on disk since you opened it. Writes go through a fixed `sh` script: it only replaces existing regular files, refuses paths outside the worktree, inside `.git` or through symbolic links, writes a temporary file beside the target, renames it into place, and keeps the file's mode.
- **Commit & push** commits only the files you saved here (as you, with your git identity) and pushes the branch, setting its upstream if it has none.
- **Card or side panel.** Open it from the file icon in a chat's header, or from an editor link card in a message. It opens inline over the chat; use Buzz's **Move to side panel** to keep it beside the chat.

## Which worktree

Buzz doesn't record a chat's worktree, so the plugin keeps one per chat on this device:

1. **From the agent.** The plugin adds an agent tool, `worktree_editor_set({ path })`, and a short instruction to call it when the agent starts using a worktree for a chat. The tool returns a link to post, which shows as the editor's card.
2. **From the chat Canvas.** If the chat's Canvas has project folders, the plugin lists their worktrees (`git worktree list`) to pick from.
3. **A folder you type.** Any folder inside a git checkout works.

**Change** in the editor's header lists the current worktree's sibling worktrees and the Canvas folders' worktrees; the current one stays until you pick another, and **Cancel** goes back.

## Install

Settings → Plugins → Manage plugins → Add → **Browse**, and choose this folder. It needs Buzz 1.0.16 or later on the desktop.

Grants: the `git` and `sh` processes, and `files` (to read file contents).

## Limits

- The lock only works one way: the plugin can't stop an agent from starting while you have unsaved edits. Save or revert them before you ask the agent to do more.
- It only sees agents on this device.
- It can't create, rename or delete files.

## Development

Plain JavaScript, no build step: `plugin.js` is the plugin. `npm test` runs the unit tests for the helpers and the write script (Node 20+).
