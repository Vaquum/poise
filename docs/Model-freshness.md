# Provider CLI and model freshness

Poise updates installed provider CLIs before model discovery and checks the
selected provider before native Chat startup and each subsequent turn. A
running answer is never restarted for an update. At the next turn boundary,
a changed CLI version resumes the same native conversation on the new binary.
Steering and permission answers do not start another update.

The policy is to use the latest release, not a version pinned when Poise was
built. The Claude SDK remains a tested protocol dependency; its bundled CLI is
not used. Poise's subscription wrapper launches the standalone Claude executable.

## Updating and discovery

Settings → Models → **Check now** and the existing scheduled model check run
`scripts/refresh-models.mjs`. Both perform the same sequence:

1. Resolve which providers participate ([Connected accounts](Connected-accounts.md#which-providers-a-model-check-maintains)):
   configured providers, plus Claude/Codex when the live status verifies a
   sign-in. The server forwards the accounts it already observed, so the
   script does not probe the CLIs again; a direct script run resolves
   the same rule itself from the same database and status commands.
2. Update the participating Claude, Codex, Grok, Antigravity and Muse CLIs
   concurrently. Nonparticipating providers are skipped without an update.
3. Read the actual launcher's version again, detecting duplicate-install issues.
4. Ask Caller's release-managed `agent-interface --refresh-models` for the
   participating providers' models (`--families` names a strict subset; the
   bare call still checks all five). With no eligible providers Caller is
   not started at all.
5. Atomically record the CLI results and per-provider discovery results, then
   invalidate Poise's model cache.

Each provider's CLI result and discovery result is `ok`, `skipped` (with the
reason `never_configured`) or a failure. Skipped providers keep their
catalogue rows, saved selections, behavior bindings and debate participants;
nothing is dropped. A check with no eligible providers reports every provider
skipped and the neutral "No connected providers to check. Connect one in
Settings → Accounts." It exits successfully: skipped is not a warning or an
error, but eligibility that cannot be established is.

Discovery uses the parent server's resolved `CALLER_BIN_ROOT` (default
`caller/.venv/bin`), passed explicitly to the refresh child. This is the same
Caller installation `/api/health` checks, including a workspace release's
separate `venv/bin` directory. A missing configured executable fails without
trying another installation or PATH. The receipt records `caller_executable`
on success and failure, with bounded failure diagnostics when spawning fails.
Direct script runs resolve the same setting themselves.

Discovery never runs inference. Claude and Grok read their model caches,
Antigravity lists its models, and Muse reads the quality levels from its free
model list. Caller starts Codex App Server with the maintained launcher or the
configured `CODEX_CLI`. Its startup refresh checks the signed-in account's
models. Caller accepts a catalogue fetched during the check by that CLI
version. If Codex cannot refresh it within 45 seconds, the check reports the
failure and keeps the existing Codex rows. Every other unavailable family also
keeps its current rows and reports its failure.

Muse discovery considers only explicit `muse-…-contributor` selectors. An ordinary
Muse default is never admitted. No contributor model means discovery
fails for Muse and retains its existing contributor choices. Caller rejects
ordinary Muse selectors in persisted catalogs; Poise rejects them on catalog
import and native Chat startup, model changes and subsequent turns.

Every Muse process also receives `--contributor-mode on`; a CLI that cannot
enforce contributor mode fails instead of falling back to ordinary billing.

Claude uses `claude install latest`. npm-installed Codex checks the latest registry version first and, when needed,
updates `@openai/codex@latest` in its existing global prefix, including optional
native packages; other Codex installations use `codex update`. Grok and Antigravity
use their update commands. Muse's launcher performs a synchronous update; its
release build is checked as well as its semantic version.

Overlapping requests share a check only when its participation context still
matches; a provider connected while the request waited gets its own check.
Separate Poise processes serialize updates for each launcher and discovery
for the shared report. A subsequent launch checks again rather than trusting
a time-to-live cache. Updaters receive only installation/network environment
variables, not model prompts or API tokens.
Only the selected provider is maintained on a native Chat turn. Caller-backed
card/editor chat, reviews, approvals, content and debate maintain their selected
providers before launch too. No unrelated packages or IDE bundles are upgraded.

## Scheduling

The scheduled check runs inside the Poise server — in service mode and on a
personal installation alike — at 07:00 in the timezone saved in Settings, or
UTC (logged) until one is set. A timezone change takes effect without
reinstalling; a drain skips the run. There is no separate calendar job: the
installer no longer writes one, and the running production server retires the
legacy personal-install launchd job at startup — the only retirer, which is
what covers managed installs that never re-run the installer. If the old job
cannot be confirmed gone, the server stands its own check down (loudly)
instead of running two.

## Failure and recovery

A CLI check has a two-minute total budget, including lock acquisition and
version probes. Discovery has a ten-minute deadline. A standalone eligibility
probe has ten seconds per status command. The enclosing manual check
and browser request also have deadlines; Checking cannot remain disabled
indefinitely. A terminated standalone refresh runner kills its updater and
probe groups.

Offline, authentication, permissions or installation failures are not reported
as a verified latest version. Existing installed CLIs remain usable with a
visible Chat warning, and a later turn retries. A failed model check preserves
existing choices and reports the affected CLI/provider instead of claiming
“nothing new.” Missing providers are not installed implicitly.

The Settings view shows elapsed time in neutral text while checking, clearing
any previous failure message and error color. A failed check is red; a successful
check restores the neutral catalog status. A check with no connected providers
says so in neutral text instead of claiming nothing new. It then shows versions
and the completed result. Refreshing the catalogue updates an untouched fresh console
to the re-resolved Chat default. Explicit model selections and
existing conversations are not moved to another model, only to a newer version
of their own.

## When a release replaces a model

The catalog keeps one version of each line, so a release replaces identities:
`opus-5.5-xhigh` leaves and `opus-5.6-xhigh` takes its place. A choice that
names the old version then means the version of the same line at the same
effort, the rule Caller applies to its own defaults:

- **The three models** run the new version from the next launch, in every place
  that uses them. Settings → Models shows it, and the next save there stores
  it. Two slots never move to the same version; the slot that already names it
  keeps it.
- **Saved configurations** show the new versions, and using one saves them.
- **Sessions** move when Poise next starts, the Manager and the Switchboard
  included. They keep their native conversation, their queue and their place in
  the list. A waiting message that names the old version runs on the new one.

A choice never moves to another line or effort by itself. When the catalog has
no version of its line at that effort, a slot takes a seed and Settings says
so, and a saved configuration is refused. The Manager waits until a person
picks a model. Any other session is deleted on startup, so a retired identity
can never be resumed, forked, or copied into a `/poise` change.

## Verification

Tests use isolated executables and version files, never the user's installations.
They cover updater ordering, shared checks, npm prefixes, Muse release builds,
failed discovery receipts, retry, cancellation/cleanup, native resume between
turns, catalogue invalidation, new-model defaults, choices and sessions that
follow a release, provider participation and skipping, entry-point agreement
and browser timeout recovery.

Upgrade compatibility: older pages stored the fixed `opus-5-high` fresh-console
default without recording whether it was explicitly chosen. That legacy value
now restores as automatic, showing the saved Chat default, with draft text
preserved. New snapshots record automatic versus explicit selection, so future
reloads preserve a person's intentional model choice.
