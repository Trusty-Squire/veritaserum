# Production stress test

Run `pnpm stress:production` with Node 24, Git, npm and pnpm. The command
builds and packs Veritaserum, installs the tarball into a disposable npm prefix,
and exercises the installed Claude Code, Codex and Goose hooks and the published
`veritaserum/pi` export. Set `VS_STRESS_OUT` to an empty directory to choose
where the report and artifacts are written.

The hermetic run sends explicit Choice responses over loopback HTTP. It checks
confident findings and returned revisions, honest uncertainty, missing
credentials, timeouts, malformed replies, and non-2xx responses. The payload
matrix includes a Claude Code transcript larger than 128 KiB, documented Codex
Stop fields, concurrent publications and a real Goose SQLite session.

The observer matches every expected turn to one audit, records queue depth and
provider usage, checks that the queue drains, and compares Git state to the
post-install baseline. The driver verifies the installed launcher targets against
tarball digests and records hook exit status and duration. Reports identify
unverified checks and preserve findings when SIGTERM or SIGINT interrupts a run.

Pass `-- --live` to add live executor smoke tests, or `-- --live-only` to run
those after installation without the hermetic fixtures. Each selected executor
uses a disposable home and removes any staged credentials when it finishes.
Live controls depend on local executor configuration and trust. Their results
are reported separately from the deterministic tests.

The July 2026 findings are [historical](STRESS-TEST-FINDINGS.md).
