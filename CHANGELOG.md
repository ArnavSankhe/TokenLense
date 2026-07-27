# Changelog

## Unreleased

### Added

- **Multi-window leader election.** Only one VS Code window per machine now
  writes the ledger and runs the capture proxy — the window that binds the
  configured proxy port. Other windows run as read-only followers, rendering the
  leader's numbers from a shared `globalStorage/live.json` snapshot (published by
  the leader, debounced 2 s; polled by followers every 5 s). When the leader
  window closes, a follower takes over by re-binding the port (retried every
  30 s). Fixes the double-counting that occurred when several windows each
  appended to the same ledger.

### Changed

- **Breaking:** removed the `port+1` fallback when the proxy port is in use. That
  fallback masked the multi-window bug by letting a second window start its own
  proxy and writer. A window that cannot bind the configured port is now a
  follower. If you deliberately ran two capture proxies on adjacent ports, set
  distinct `tokenlense.proxy.port` values per window instead.
