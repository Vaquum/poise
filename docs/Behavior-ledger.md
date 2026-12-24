# Behavior ledger

The workspace exposes a compact, read-only view of individual firings of its
existing Behaviors and their downstream attempts. Each retained instance
has a permanent 64-character hexadecimal hash. The ledger observes work; its
state never controls eligibility, claims, retries, locks, metrics or launches.
Capture does not wait for storage and adds no Caller reads.
Ledger states map to the shared contract in [Error-state handling contract](Error-State-Contract.md).
Published partial change requests retain the native `incomplete` outcome;
the [review contract](Behavior-Contract.md) defines coverage and clearance.

A native `review_target_closed` outcome supersedes an obsolete review panel,
including configured slots that never started. It does not claim publication
success or worker termination: started siblings keep their running or unknown
activity, and Caller retains its original failure and receipt evidence. An
ordinary head-change supersession still leaves the panel pending for its next
head; a later admission cannot inherit an earlier target-closure observation.
A failed launch whose pull request closed reports that outcome once per closure,
stamped with the latest one, and once more after a restart.

## Read interface

Use the current workspace owner/loopback authority. There is no new public
machine token or gateway scope. All routes accept GET only:

| Route | Result |
| --- | --- |
| `/api/behavior-ledger?limit=50&cursor=...&parent=...&repository=...&number=...` | Page of roots and attempts; optional parent restricts children, optional repository plus number selects that GitHub target |
| `/api/behavior-ledger/ID` | One retained instance |
| `/api/behavior-ledger/changes?cursor=...&limit=50` | Ordered upserts and removals |
| `/api/behavior-ledger/health` | Capture health, including unavailable storage |

Responses contain `version: 1` and `health`. Limits are integers from 1 to 100.
A target lookup passes both `repository` (`OWNER/REPO`, at most 140
characters) and `number` (positive integer) together; either alone returns
400. Repository matching is case-insensitive, matching GitHub identity.
It selects retained roots and attempts for that target from captured
data, under the same authority, limits and freshness contract, with no
additional Caller or GitHub collection. An empty or stale filtered result
must not establish that no work is running; check `health` for pending,
dropped, gaps and stale coverage.
The store indexes the case-insensitive repository and target number, so sparse
and absent target lookups seek within that target. Opening an existing store
adds this index without changing its identities, coverage or cursors.
Start with a list request without a cursor. Its `watermark` is a changes cursor;
follow `nextCursor` until null, then consume changes from that watermark.
List pages freeze their creation boundary. Apply upserts by increasing record
`revision`; apply removals and retain their revisions. A changes response always
returns a usable `nextCursor`, even when empty. Save it after applying the page.
Concurrent writes can appear in both bootstrap and changes; revisions make
reapplication harmless.

Cursors are opaque, authenticated and workspace-store-specific. A malformed or
altered cursor returns 400; expired coverage or a replaced store returns 410 and
requires a new bootstrap. Unknown IDs return 404; a retained removal proves 410.
Normal restarts preserve cursors. Restoring an older identical backup requires
an operator-directed fresh bootstrap. Read saturation returns 429 with
`Retry-After`; unavailable or timed-out reads return 503. Health stays readable
with status 200 when storage is unavailable. Existing authentication and request
guards still apply.

Responses also carry bounded `Server-Timing` headers, without changing their
version 1 JSON. `ledger-handler` starts at the guarded ledger handler, not at
socket arrival. `ledger-queue` measures admission to dispatch; `ledger-active`
measures dispatch to resolution, including IPC and main-thread scheduling.
`ledger-queue-timeout` and `ledger-active-timeout` distinguish where the existing
deadline expired. A queued timeout may identify the fixed blocking operation
as `ledger-blocked-loss`, `ledger-blocked-caller`, or another ledger operation.

Completed reads may include `ledger-worker`, `ledger-read`, `ledger-pending`
and `ledger-encode` wall durations. `ledger-budget-scan` measures only the
existing usage-count/byte and retention-boundary SELECT groups, including
prepare, binding and row materialization. It is part of those worker phases,
not total SQL-engine time; do not add nested durations together. Missing,
invalid or over-one-day timings are omitted. A still-active operation has no
completed worker timings. No early headers or late-result wait is added.
Rejected selectors may measure their existing health fallback.
Headers contain fixed metric names and numeric milliseconds only, with no
identifiers or payloads; they are not retained. When a client receives no
usable response, handler arrival and the missing phases remain unknown.

The shipped command uses the same fixed GET routes and emits JSON only:

```sh
node dist/behavior-ledger.js list --limit 50
node dist/behavior-ledger.js list --repository OWNER/REPO --number 123
node dist/behavior-ledger.js get HASH
node dist/behavior-ledger.js changes CURSOR
node dist/behavior-ledger.js health
```

`--base-url` accepts an HTTP numeric loopback origin, defaulting to
`http://127.0.0.1:${POISE_PORT:-5555}`. Redirects are refused; reads have a five
second deadline and 512 KiB response bound. Exit 0 means a successful reply with
complete health; 1 means HTTP/transport failure or incomplete/stale coverage;
2 means invalid arguments. The command emits server JSON unchanged.
In service mode invoke it from the installed release at
`~/.poise/releases/<release>/poise` (the release named by the
`~/.poise/releases/current` file) or `/opt/poise`, through existing
owner/operator execution.

## Per-PR status projection

`GET /api/behavior-ledger/pr-status?limit=50` answers "why isn't PR N merged
yet" with one row per open pull request from the configured account pair,
each linking to the ledger target lookup for drill-down:

```sh
node dist/behavior-ledger.js pr-status --limit 50
```

The status reply uses schema `version: 2`; the other ledger replies stay at
version 1. The CLI accepts status versions 1 and 2 for rolling compatibility,
without accepting version 2 on ordinary ledger operations. Same guards,
GET-only method, 512 KiB bound, and CLI exit codes as the
ledger routes. `limit` is an integer from 1 to 100, default 50; the reply
carries `totalOpen` and `truncated` when the limit cuts rows. Flagged rows
sort first, then oldest opened first. Each row shows open age since
datastore `created_at` (GitHub exposes no first-push time), completed
review rounds from the same counter the cap uses plus cap and next round,
the latest verdict with its head and whether it is on the current head, CI
state on the current head, merge-queue state, and a one-line current
blocker. A row is flagged past 60 minutes of age, or when its blocker
identity stays unchanged for more than 15 minutes.

The blocker is a closed vocabulary, first match wins: `not_eligible`,
`held` (legacy dead letter/quarantine, or canonical chain hold/uncertainty),
`review_running`, `awaiting_author`, `awaiting_review`, `ci_pending` /
`ci_failing`, `unresolved_threads`, `conflicting`, `behind`, `blocked`,
`approved_not_enqueued` (with sub-reason), `in_queue`, and `unknown`
naming the missing input. `awaiting_review` includes an approval that waits for
the author to answer filed findings; its line names the issue and the end of the
wait until something happens on the pull request, and again once a check finds the
wait still open. Other active reasons stay in `details`. Approvals
need proof of currency; a change request stands until a new head or verdict
disproves it. Queue membership short-circuits the merge gates: head-CI
churn during integration never masquerades as the blocker. A vanished queue
entry reads as a removal without inventing its cause. Flags are display
only and never raise alerts or influence execution.

Legacy CI blocker lines append ` · conflicts with base` when the same fresh
cached head has merge state `DIRTY`. Both causes appear on Board while its CI
state and phase stay unchanged. Stale evidence and native queue membership
retain the precedence above.

When its provider cut the last review off, a waiting pull request's line names
what that reviewer needs instead of the rounds, until the reviewer works again.
A reached cap is named first.

Legacy rows also include live PR-scoped review and approval check failures in
`blocker.details`, ahead of historical details, with their recorded target, lane,
review slot, reason and retry time. Their revision is unverified. An uncleared
retry reads as due at and after its timestamp; clearing the scheduler failure,
including through a successful no-op, removes the detail without changing blocker precedence.

Legacy review incidents show an automatic retry time only for an exact, validated
no-action Call eligible under the scheduler's existing failure and timeout-stop
rules. A stored failure timer alone grants no retry. Unresolved publication holds
retain the original Call and recovery refusal, or the next action to inspect that
Call and reconcile publication, without changing stored evidence or timestamps.

For legacy PRs, a live review on the verified current head can move past-revision
review failures into `blocker.details`, retaining their head, cause and time.
Attribution uses full-SHA targets, matching launch evidence, or already-cached
Caller history matching the original Call/correlation, repository/PR, behavior,
actor and source after its launch is released. A newer launch on the same target
supplies no identity for an older incident. Current-head, conflicting,
unreadable or unattributable holds, ambiguous publication and PR-wide quarantine
keep precedence. A same-head model stop stays primary while a live review on
that head appears alongside it in `blocker.details`. Without usable merge-candidate head
evidence and a matching live claim, retained incidents remain held. The row's
ledger link keeps the original evidence accessible; execution gates are unchanged.

Collection is read-only: one cached datastore listing per minute at most,
pure launch-ledger and dead-letter reads, and the merge-candidate reading
the existing merge-prs tick already fetched (rollup state, review decision,
merge state, thread counts, and queue support ride the same GraphQL
fields at zero added cost). No Caller invocation, no GitHub request, and no
claim, retry, incident, queue-admission, or launch change. Blocker-since is
observed at read time and kept in memory only; it resets on restart
(`sinceRestart`) and restarts on every A→B→A transition. Unreadable or
initializing datastores appear as explicit per-organization coverage, never
as an empty success; stale or unavailable inputs render `unknown` with the
source named.

Rows now name `ownership.engine` as `v1` or `v2`. Legacy rows retain the
counter/cache rules above. A v2 row reads the canonical chain projection,
including phase, holds, uncertain invocations, head-pinned native check rollup
and queue evidence; it does not substitute the legacy merge cache or review-cap
escape. Its `ownership` includes chain identity, sequence, confirmed merge SHA,
review-pending state and a canonical journal link. `ownership.reviews` reports
verified current-head review slots against the observed required panel; both
counts are `null` when the observation is stale or unavailable. The legacy
`rounds` fields are `null` for v2 because that counter does not govern chains.
A confirmed merge with an open review obligation stays distinct from completion;
a fully completed chain is excluded even if the datastore still lists its PR
as open. Closed PRs absent from that listing remain visible in the chain list.

Queue attribution names the original accepted enqueue invocation when its
validated receipt matches the actual entry. Merely observing an entry, including
a successful `in_queue` response, does not acquire mutation attribution. A later
observation cannot erase an earlier accepted enqueue for that same entry.
An ejection applies only to the canonical chain's latest queue participation on
the current head, with a removal at or after that admission. An older head's
removal or unrelated queue history cannot hide the current CI/review blocker.

V2 uses the decision path's two-minute observation-freshness bound. Missing or
unrecognized check rollups stay unknown; an empty failing-check list is not
proof of success. Held/uncertain ownership remains visible even when PR state
is stale. A legitimately owned model invocation remains the current phase with
its age. Running PR reviews refresh open PR evidence on the existing two-minute
boundary, so queue admission can surface in work diagnostics before review settles.
Other owned invocations skip GitHub re-observation; those old facets remain unknown
without falsely marking the collector stale. Missing observations remain distinct.
Other stale chain evidence marks reply health
stale. Current phase switches/pauses, the chain admission pause and the release
barrier remain meaningful; recorded holds and policy refusals are retained. A contradictory
journal or ambiguous ownership fails the existing endpoint with 503 instead of
falling back to legacy status. Indexed target lookups validate selected journal
projections without loading unrelated histories. The existing in-memory blocker
clock applies to both engines; ordinary refreshes do not reset an unchanged
blocker. Status reads start no worker and collect no additional GitHub evidence.

Quiescent held/merged ownership can also deliberately defer observation under
the [bounded reconciliation cadence](Behavior-chain.md#bounded-reconciliation).
`ownership.reconciliation` names its next observation as an ISO time, or null
when immediately eligible, a completed chain needs no further read, or GitHub
cannot supply a missing original action response; `waitingForOriginalResponse`
distinguishes the latter. During
a native resource wait, optional `waitingForResourceRelease` is true and no
GitHub read is scheduled, while the original Caller receipt remains eligible
on every pass. An uncertain model invocation retains its capacity and held
state without declaring the deliberately skipped GitHub read stale. During
a scheduled wait, `observation: skipped-while-owned` retains the hold and unknown
GitHub facets without falsely marking the collector failed. A due but unserved
read is still stale. This is derived read-only scheduling information, not
permission to retry a write or alter an obligation.

## Health split

`/api/health` carries the ledger twice: `dependencies.ledger` for whether
capture is draining now, and `history.ledger` for cumulative completeness.
Both come from a synchronous in-memory snapshot, never from the worker queue,
so a wedged worker cannot slow health down (a worker round trip has a
two-second budget; health never queues one).

`dependencies.ledger` reads `degraded` while the oldest queued capture
outwaits the ten-second stall budget or capture loss is still unreported,
and `unavailable` once the worker has failed or the store reports itself
unavailable (an unopenable database, an unwritable journal), even with the
queue drained; anything else reads `ok`.
Cumulative `dropped` counts and retained gaps stay in `history.ledger` and
never affect readiness: a ledger that once lost a capture must not read
degraded forever. A queue age past the budget on two minute-checks in a row,
a dead worker, and any lost-capture increase alert through the durable alert
path. Loss is baselined per store generation, so history alone never
re-alerts.

## Meaning and evidence

A firing groups explicitly admitted work. PR review panels retain their native
scoped panel identity across head changes and retries. Approval requests use
their full native request identity. Issue panels freeze applicable configured
slots before temporary authentication/capacity filtering. Missing slots remain
pending. Disabling or shrinking a panel does not invent a completion.
Manual reviews and explicit replays create fresh firings; their ancestry is
unknown unless native replay adoption supplies evidence for the original work.
Each actual direct resolve, merge, CI-rerun or age-close invocation creates its own firing.

Records carry target, source, actor, times, state, activity and bounded native
references. A panel root has no single head; its children can have different
heads. Root state follows the latest attempt in each planned slot, with
running, held, unknown, pending, failed, superseded, completed precedence.
A superseded PR-review attempt leaves its panel pending for native relaunch.
Native settlement overrides passive Caller observations. A native-settled
terminal firing never downgrades: a delayed unknown or conflicting observation
merges new references without touching its proven state, outcome, head or
completion time. `activity` separately
reports running, settled or unknown: held/failed never by itself proves idle.
Missing, duplicate, quarantined or stale evidence remains uncertain.

References identify existing Caller, GitHub or Logging evidence; they do not
archive it or promise permanent availability. Resolve details through existing
authorized readers. Service Logging still requires its owner session. Direct
raw mutation receipts are not archived by the ledger. Prompts, responses,
stdout, stderr, credentials and diagnostic prose are never stored here.

## Coverage and bounds

`health.status: ok` with zero pending/dropped captures, no gaps and no detail
floor means complete capture since `coverageStart`, within retained coverage.
A fresh capture heartbeat does not prove fresh Caller evidence. Relevant source
evidence older than 125 seconds becomes unknown/stale; no additional poll is
performed.
The open/closed worker epoch and a separate bounded health journal preserve
unclean-restart and capture-loss gaps. Restarted direct work with no observed
native settlement remains unknown. The ledger has no historical backfill.

A gap episode opens on loss, restart, eviction or journal failure, and a
successful observation seals the last episode: only a later gap of the same
reason without an observed recovery in between extends it. Event order decides,
so a capture landing on the old endpoint still starts a new episode. A restart
gap spans the last persisted proof the worker was alive to the reopening, and
stays open (`until: null`, uncertainty not yet recovered) until the store
demonstrably opens or a capture commits; failed opens and failed captures
establish no recovery. A loss marker spans the first unreported loss to its
commit, so pump delay widens the interval instead of shifting it.

Half-open reporting windows own their start instant: a zero-duration gap
exactly at a cutoff belongs to the window starting there, never to both
neighbors and never to neither. `detailFloor` marks compacted history: gaps at
or below it are coarse summaries of uncertainty that existed, not exact
episodes; only time after the floor with no overlapping gap reads complete.
Journals written before the floor keep their old envelopes coarse from the
migration cutover. A rejected journal (oversized, malformed or unknown version)
starts fresh with an `unavailable` gap: its history is not trusted.

A separate worker owns `behavior-ledger.db` beside `POISE_DB` (by default
`~/.poise`); it never migrates the behavior cache. `POISE_DB=:memory:` also makes
the ledger ephemeral. Caller pages and exact selections contribute the Calls
they contain. Only a complete Caller history can report that a pending Call
is missing. Repeated pages therefore preserve the last observed state for
pending Calls outside the selection. Files use private permissions and SQLite rollback
journaling. Capture queues arrivals past 1,000 queued observations or 2 MiB
while the worker drains, and spills new arrivals explicitly with loss markers
only once the oldest queued capture outwaits the ten-second stall budget or
the worker has failed. Startup uses the same stall budget while readiness is
pending. Caller evidence waits while 128 captures are queued: every complete
history repeats what the ledger has not taken, newest Calls first. A restart,
which repeats the evidence of every unsettled attempt, thereby leaves the queue
to admissions and outcomes, which arrive once.
Captures the store rejects as storage failures wait at the
head of the queue and retry; observations the store rejects as invalid are shed
with loss accounting. On a selected capture turn, the worker commits up to 32
queued captures from the leading run in one transaction and acknowledges them
only after commit. Retention
still applies after each observation. A failed group rolls back. Storage failures
remain eligible for batching after backoff; 4xx rejections retry individually,
so a rejected observation cannot discard its valid neighbors.
Loss diagnostics (`behavior-ledger.capture_loss`) identify queue saturation,
oversized/invalid captures, store rejection, worker failure or shutdown timeout,
with queue count, bytes, age and limits; rejection includes the worker's error
code. They report the first unreported loss and changes of cause, while durable
`dropped` and gap accounting retain the total.
A store that fails to open retries on later operations,
and health names the cause in `unavailableReason` (`worker_unavailable`,
`store_unavailable`, `journal_unavailable`, `read_timeout`) until reads observe
recovery. A read that misses its budget while the worker reports nothing wrong
names `read_timeout`; `unavailable` never surfaces without a reason.
The store keeps usage and pending counts incrementally and trims retained
changes by sequence arithmetic, so reads never scan retained history.
Reads allow 16 outstanding requests and a two-second budget. Each completed
capture permits one waiting read before
ordinary FIFO resumes. Reads can return a committed prefix with pending
captures reported in health. Startup yields after two seconds while the same
worker may still initialize; reads remain unavailable until valid readiness
arrives, then queued capture resumes. Actual worker failures remain unavailable.
Shutdown returns to its caller within two seconds. At that deadline it stops
waiting for queued reads, and the worker continues draining accepted captures
before it closes SQLite and exits naturally. Storage failures after the
deadline are recorded as capture loss instead of retrying indefinitely. The observer
keeps that worker and its generated asset until its actual exit. A deadline
never force-terminates an isolate that may be executing native SQLite work.
`stop()` resolving means admission has stopped, not that the worker has exited.
Code that removes ledger files must then await `observer.waitForExit()`; that
promise also covers initialization still in progress. If native work never
returns, the worker remains tracked and that promise remains pending. Health
reports `stopped` with outstanding captures in `pending` and failed work in
`dropped`; it does not claim the capture committed or that files are safe to
remove. A protocol-failed worker can be terminated only after readiness and
with no request in flight; active or uncertain native work closes cooperatively.
The deterministic native-stop fixture extends SQLite's lock wait only in the
test to hold an active native call across the deadline. Production retains its
zero lock-wait timeout. The observed burst-test crash also involved teardown
removing SQLite files before the abandoned worker exited.

Retention targets 30 days from meaningful updates, bounded by 10,000 instances,
30,000 changes, 32 MiB accounted metadata, a 64 MiB main database, at most
32 attempts per root and 4 KiB per record. Age pruning removes only settled
terminal roots whose children are also settled and terminal, and finds them in an
index of their own, so unresolved roots kept past the target cost a write nothing.
Opening an existing store replaces the former index. Under pressure,
those roots are pruned ahead of unresolved work and its parents, with settled
direct no-write firings first. The attempt cap preserves each slot's latest
attempt and removes older settled terminal attempts before unresolved ones.
Review firings and attempts leaving the live ledger move to the workspace's
persistent `behavior-ledger.db.reviews` archive in the same SQLite transaction.
The archive keeps review evidence and its original identities without the live
projection's retention cap. The exact record URL still resolves. To include
archived rows in a paginated target or parent query, add `archive=1` to
`GET /api/behavior-ledger` with `repository` and `number`, or with `parent`.
For example, `/api/behavior-ledger?repository=velocinbio%2FFoldLedger&number=18&archive=1`.
The regular list, counts and changes continue to describe the live projection.
An explicitly captured late result updates the archived attempt by its original
identity. A missing paired archive makes the ledger unavailable.
These priorities also apply to existing records on reopen. Capacity can shorten
history; unresolved-work removal without preserved evidence records a gap. Root eviction removes its
children. The rollback journal can add approximately 65 MiB; the independent
health journal is at most 8 KiB.
Consumers must respect health, removals and 410 resync responses rather than
assuming a fixed retention period.

This contract is generic workspace functionality. Proxy delivery, public
coordinator credentials and any pilot deployment configuration are separate work.
