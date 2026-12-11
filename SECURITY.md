# Security policy

## Supported target

This release is audited for **Windows x64, DSH 0.2.2-rc.1**, using the JSONL session persistence and SQLite query backends. Other runtimes or backends are not automatically supported; the adapter refuses unknown lifecycle/storage layouts.

## Destructive operations

Session deletion is permanent and has no recycle bin. The plugin preserves project workspace files, independent forks and shared attachment objects whose exclusive ownership cannot be proven. It cannot erase external backups, cloud uploads, SSD remnants or memory copies.

Only an authenticated owner may request the deletion RPC. The UI uses an explicit confirmation and a short-lived, connection-bound, single-use prepared token. The agent tool separately requests a real human decision; delegated subagents cannot approve it themselves.

Running sessions and their owned descendants are refused. Idle teardown does not grant permission to stop unrelated work. Partial failures remain visible and require investigation.

In DSH 0.2.2-rc.1, reminder ownership follows `target.kind` and `target.sessionId`, not the acting/notification `involvedSessionIds`. Only tasks bound to the deleted Session are removed, through the Schedule owner's atomic batch. Independent Host-wide tasks, tasks targeting other Sessions, and their saved delivery history are preserved, including copies referring to the deleted Session. A pending reserved delivery blocks deletion rather than allowing the task to recreate a deleted identity later. The write fence permits legitimate not-yet-created `new_once` targets.

The SessionStore announcement must be `complete` and quiescent before bare publication teardown. Unknown or older announcement layouts fail closed. The manifest admits the 0.2.2 series starting at rc.1, not 0.2.3 prereleases. A passing preflight is not an audit of changed behavior behind an unchanged API. Do not use a wildcard or grant a version exemption.

## Reporting a vulnerability

After this repository is published, enable GitHub's private vulnerability reporting and use **Security → Report a vulnerability** when available. If that option is not available, a public issue should contain only a sanitized description of the issue; arrange a private channel before sharing sensitive evidence.

Do not post API keys, tokens, full profile configuration, private session logs, attachments, personal paths or unrelated workspace files. Use a minimal disposable fixture and include:

- DSH version, OS/architecture and Node.js version;
- which ownership or storage check could be bypassed;
- a sanitized reproduction and expected/observed behavior;
- whether any real data was modified and which recovery actions were taken.

Do not test a suspected bypass on important or unrelated session storage. The included destructive tests only target their generated fixture directory.

## Maintenance guidance

Before adding support for another DSH release, review private runtime seams, Windows identity/lease behavior, queued durable writes, owned-child admission, index cleanup and independent-fork preservation. Do not remove safety checks merely to make an unsupported version install or delete successfully.
