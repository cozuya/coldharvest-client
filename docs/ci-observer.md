# Exact source and CI observations

`scripts/observe.mts` is a source-only, read-only development utility. It verifies an
explicit clean checkout and records one observation of an explicitly selected GitHub
Actions run. It performs Git reads, GitHub API **GET** requests and local evidence
writes. It never installs, dispatches or reruns a workflow, changes runners, or merges.
It is excluded from the production package by the existing package allowlist.

Run with Node 24.12+ and Git supporting `--no-lazy-fetch` from a dependency-installed
source checkout. Unsupported Git fails closed; the utility never upgrades tools:

```sh
node scripts/observe.mts --spec /absolute/observation-spec.json --run-dir /absolute/private-evidence
```

The separate bounded evidence capture command retains its older Git compatibility;
the no-lazy-fetch capability is required by this observer's source and provenance checks.

Create the evidence parent yourself with mode `0700`. Every invocation creates a new
private `observation-*` directory. A minimal spec is:

```json
{
  "source": {
    "root": "/absolute/clean/client-checkout",
    "commit": "<exact 40-character commit>",
    "tree": "<exact 40-character tree>",
    "base": "<original review base commit>",
    "contractSha256": "<CONTRACT_SOURCE.sha256 from src/service/contracts.ts>"
  }
}
```

Choose expected identities from the accepted review/qualification receipt, not from
whatever happens to be checked out. The observer checks the actual root, clean HEAD,
its tree, base ancestry and the repository's pinned contract. It checks source again
after observation. This is a point-in-time observation, not a checkout lock.
Inherited Git repository/index overrides and replacement objects do not select source.
Lazy fetching is disabled; missing local objects report unavailable rather than
contacting a Git remote. Local graft files are rejected because they alter ancestry.
Index entries marked assume-unchanged or skip-worktree (including sparse checkouts)
are rejected: Git status can hide edited bytes behind those flags. The utility and
observed checkout must use the same contract pin (the receipt in `vendor/contracts-source.json`, currently
go-v2.1) rather than loading executable contract metadata from a different revision.

Optional `source.artifacts` contains `tarball` and `manifest`, each with absolute
`path` and approved `sha256`. Their bytes must match, the manifest's `sha256` must
bind that tarball, and its `hashes` entry for the pinned contract must agree. This
checks **recorded hash bindings**, not archive contents or installation eligibility.
The existing qualified installer owns archive-content checks. Metadata is limited
to 8 MiB, package bytes and qualification logs to 128 MiB.

Optional `source.qualification` is another approved `{ "path", "sha256" }` binding;
it requires artifacts. This is the externally retained review record, as in
the historical C09 receipt,
distinct from `packed.json`; no repository script generates it. The record must declare passed/exit 0,
zero live provider calls, exact clean client commit/tree, original review base, four
completed reviewers and matching package/manifest hashes with verified file hashes.
Its retained review report and qualification log must match their recorded digests.
The result says `bound-passed-record`: it verifies those recorded assertions, **never
performs or certifies new qualification**. Without a receipt it says `not-supplied`.
A different commit cannot inherit qualification even if its tree is identical.

To observe CI, add `ci` to the same spec:

```json
{
  "repository": "cozuya/coldharvest-client",
  "runId": 123,
  "workflow": ".github/workflows/ci.yml",
  "branch": "main",
  "event": "push",
  "runners": ["ubuntu-24.04", "macos-15"],
  "jobs": [{ "name": "<exact job name>", "steps": ["<required check step>"] }]
}
```

Populate `jobs` and required `steps` from the workflow at the expected source revision;
include every required Node lane. The utility does not infer required-check settings
or parse workflow YAML. Names must be unique and nonempty. `event` also permits
`workflow_dispatch`. The local authenticated `gh` CLI must have read access.

The observer reads the run, all jobs for its exact current attempt, then the run
again. It checks repository, URL, commit, tree, branch, workflow, event and job attempt
bindings. Pagination is bounded to 20 pages of 100 jobs; missing pages, changing counts,
duplicate IDs and malformed responses fail closed. A rerun or status change during
observation yields `changed-during-observation`; rerun the observer to reconcile.
An attempt containing only a subset of required jobs stays incomplete; successful
jobs from older attempts are not borrowed to fill missing evidence.
`queued`, `in_progress`, `waiting`, `pending`, `requested`, `failed`, `cancelled`,
`skipped`, `stale`, `incomplete` and `unavailable` remain distinct from `success`.
Success requires a completed successful run, all actual jobs completed successfully
on an allowed runner, and exactly one successful instance of every required job and step.
`runners` names GitHub-hosted jobs by their image label (`ubuntu-24.04`, `macos-15`) and a
self-hosted runner by its exact runner name; a self-hosted runner carrying an image label does not
count as that image. A skipped/missing required step cannot be hidden by overall success.
Other steps, including platform-specific skips, remain visible in the full receipt.

Exit 0 means `identity-verified` (no CI requested) or `success` (CI requested); all
other observed states exit 1. The bounded terminal view uses [evidence tooling](evidence-tooling.md).
Its header identifies the **utility's checkout**; `sourceCommit` and `sourceTree`
identify the **observed checkout**. Full job/step details are in `receipt.json`.
Each API request retains its request record, complete stdout/stderr and an outcome
with exit status and hashes. Raw diagnostics are private and may contain sensitive
information; the bounded view does not print them. Requests time out after 60 seconds.

After interruption, keep the old directory. `started.json` without `receipt.json`
means an unfinished observation, never success. Invoke the same spec again to fetch
fresh state into a new directory; prior green receipts are not reused. A receipt
is historical evidence for its recorded source/run/attempt, not permission to merge.
