# ColdHarvest offline export inspector

An early, useful ColdHarvest utility: inspect an extracted run-data export and
check its files against `SHA256SUMS`, entirely on your computer. This prerelease
does not run research or connect to the unfinished ColdHarvest website/backend.

Requires Node.js 24.12.0 or newer. Install the explicit prerelease tag:

```sh
npm install --global coldharvest@next
coldharvest --help
coldharvest --version
coldharvest inspect ./extracted-export
```

If you already use a local development version of `coldharvest`, use a separate
npm prefix to avoid replacing it. Only the `coldharvest` executable is installed;
there is no `ch` alias or installation hook. Use the explicit `next` tag: on a
package's first publication, npm can also assign `latest` automatically despite
`--tag next`. This does not make the prerelease a production research client.

## What inspection reports

When `run-summary.json` is present, the command displays `problemNo`, `title`,
`status`, `scientificOutcome`, and each `stages` entry's `role` and `state`.
Missing fields are labelled “not recorded”; a missing summary still permits
checksum validation. Other JSON fields are ignored. Displayed fields are bounded
and terminal control characters are escaped. Raw evidence, prompts, identity
objects, credentials and file contents are never printed.

`SHA256SUMS` is required. Each line contains a 64-character hexadecimal SHA-256
digest, a space, a space or `*`, then a relative filename (the standard
`sha256sum` text/binary format). LF and CRLF lines, spaces in filenames and a
single leading `./` are supported. All listed files are checked, with failed
filenames and a count reported. Files not listed are not checked.

Exit codes:

| Code | Meaning |
| --- | --- |
| 0 | Every listed checksum matched; summary absent or valid. |
| 1 | A listed file is missing, changed, unsafe or unreadable. |
| 2 | Invalid usage/directory, malformed summary, or missing/invalid checksum manifest. Takes precedence over 1. |

Metadata files are limited to 1 MiB, manifests to 10,000 entries and summaries to
1,000 stages. Empty/duplicate manifests, absolute paths, traversal, symlinks,
multiply linked files, special files, Windows device/stream paths and escaped
checksum filenames are rejected. Evidence files are hashed in bounded chunks.
Use a stable extracted directory: do not modify it while inspection runs.

No network requests, uploads, login, API keys or model usage occur during
inspection. Matching checksums confirm agreement with the local manifest, which
may itself be untrusted; they do not authenticate the export, establish archive
completeness, or certify scientific results. Run status and outcome are reported
as recorded, without independent verification.

## License

Copyright © 2026 Chris Ozols. All rights reserved. The included [LICENSE](LICENSE)
permits installation and use of this unmodified prerelease; it is not open source.
Third-party dependencies retain their own licenses.
