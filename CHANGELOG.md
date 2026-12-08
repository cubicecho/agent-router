# [0.22.0](https://github.com/cubicecho/agent-router/compare/v0.21.0...v0.22.0) (2026-12-08)

### Features

* pass retry headers back and take larger bodies at the model door ([ce3ebcb](https://github.com/cubicecho/agent-router/commit/ce3ebcba2a6feb72d429212ad338101f30935ddf))

# [0.21.0](https://github.com/cubicecho/agent-router/compare/v0.20.0...v0.21.0) (2026-12-08)

### Features

* let the admin introspect in production ([8ee8e37](https://github.com/cubicecho/agent-router/commit/8ee8e3748779cbf1ce1fe4ae1c7ec4b29055a041))

# [0.20.0](https://github.com/cubicecho/agent-router/compare/v0.19.0...v0.20.0) (2026-12-08)

### Features

* announce the standalone host's /v1 on the LAN behind MDNS_ADVERTISE ([72cd293](https://github.com/cubicecho/agent-router/commit/72cd29315c07a1c9c02e4ec5e83c51be6d494c82)), closes [#35](https://github.com/cubicecho/agent-router/issues/35)
* let a joining worker find the router on the LAN ([ec8b412](https://github.com/cubicecho/agent-router/commit/ec8b412ede44bbc865b77dbfc66874a6ad031a14)), closes [#22](https://github.com/cubicecho/agent-router/issues/22)

# [0.19.0](https://github.com/cubicecho/agent-router/compare/v0.18.0...v0.19.0) (2026-12-07)

### Features

* let a worker with no key ask to join, for an admin to approve ([9ba58b9](https://github.com/cubicecho/agent-router/commit/9ba58b948daa1bdf5f13c8ca07ee35df0e040948)), closes [#22](https://github.com/cubicecho/agent-router/issues/22)
* **worker:** ask to join with AGENT_ROUTER_JOIN and save the key collected ([1d13e37](https://github.com/cubicecho/agent-router/commit/1d13e379832f8e5edab8fc122e2f64743583d32d)), closes [#22](https://github.com/cubicecho/agent-router/issues/22)

# [0.18.0](https://github.com/cubicecho/agent-router/compare/v0.17.0...v0.18.0) (2026-12-07)

### Features

* **worker:** drop built-in workdir; ship a default WORKER_CONFIG with ${WORKER_ROOT} ([786f564](https://github.com/cubicecho/agent-router/commit/786f5646ab52ec99a75c9b1f47f8b07c6f7c8264)), closes [#28](https://github.com/cubicecho/agent-router/issues/28)

### BREAKING CHANGES

* **worker:** the worker has no built-in workdir server. Prompts that
  call workdir__open_repo or workdir__list_dir stop working: use
  git__git_clone (and git__git_worktree) from cyanheads/git-mcp-server and
  files__list_directory from @modelcontextprotocol/server-filesystem, as in
  the shipped worker-config.example.json. WorkerDeps loses `git` and
  `workdir`, and a config server named "workdir" is now started like any
  other.

# [0.17.0](https://github.com/cubicecho/agent-router/compare/v0.16.0...v0.17.0) (2026-12-07)

### Features

* **standalone:** link each workspace to an mcp-router endpoint ([1e7ad19](https://github.com/cubicecho/agent-router/commit/1e7ad1938afbb114ca8d80e91f8aa3701ff0920c)), closes [#32](https://github.com/cubicecho/agent-router/issues/32)

# [0.16.0](https://github.com/cubicecho/agent-router/compare/v0.15.0...v0.16.0) (2026-12-07)

### Features

* **mcp:** stop reading the cubicecho.com/can-elicit flag ([667bfce](https://github.com/cubicecho/agent-router/commit/667bfce6264a65c53295366803357c39b8a65aff)), closes [#24](https://github.com/cubicecho/agent-router/issues/24)
* **standalone:** serve the router's public address, and page and sort providers ([ee4745b](https://github.com/cubicecho/agent-router/commit/ee4745b6f8e2690e16cb8adb4f4d7e93db0a50ed)), closes [#32](https://github.com/cubicecho/agent-router/issues/32)
* **workers:** limits of concurrent runs, per worker and per workspace ([8e01291](https://github.com/cubicecho/agent-router/commit/8e0129169f273b9410c1beef85a098de1e609237)), closes [#32](https://github.com/cubicecho/agent-router/issues/32)

### BREAKING CHANGES

* **mcp:** a /mcp call that sends only _meta["cubicecho.com/can-elicit"]
  has a server's questions declined. Name elicitation in
  _meta["io.modelcontextprotocol/clientCapabilities"] instead.
* **workers:** the worker package's settings lose maxRunsAtOnce. Set the
  worker's own limit with WORKER_MAX_CONCURRENT_RUNS, or WorkerConfig's
  maxConcurrentRuns, instead.

# [0.15.0](https://github.com/cubicecho/agent-router/compare/v0.14.0...v0.15.0) (2026-12-05)

### Bug Fixes

* **mcp:** refuse bad calls and task requests with their JSON-RPC codes again ([8612d85](https://github.com/cubicecho/agent-router/commit/8612d85182197b945027df14bebb02d6c656efbe))

### Features

* **mcp:** ask for the session through the com.cubicecho/session extension ([62a5bce](https://github.com/cubicecho/agent-router/commit/62a5bcee0c6cdccbb25fb81e35d844438bf5c8be)), closes [cubicecho/mcp#3](https://github.com/cubicecho/mcp/issues/3)

# [0.14.0](https://github.com/cubicecho/agent-router/compare/v0.13.0...v0.14.0) (2026-12-05)

### Features

* **mcp:** serve /mcp on MCP SDK v2 for both protocol eras, on server-kit 0.20 ([88e096a](https://github.com/cubicecho/agent-router/commit/88e096ad7bc1872ceeac229930745da24b9aa7f6)), closes [#29](https://github.com/cubicecho/agent-router/issues/29)

### BREAKING CHANGES

* **mcp:** an unknown agent, an empty message and the task
  methods' refusals (no such task, an ended task, a bad cursor, a waiting
  run) were JSON-RPC -32602/-32600 errors and are now -32603 with the same
  message, since mcp-host 1.0 exports no ProtocolError. They return to
  -32602 with mcp-host 1.1.

# [0.13.0](https://github.com/cubicecho/agent-router/compare/v0.12.0...v0.13.0) (2026-12-05)

### Features

* **mcp:** file a call under the session its _meta names ([dc8d15a](https://github.com/cubicecho/agent-router/commit/dc8d15a8075799a4ea623526d1e398e7a1255bb1)), closes [cubicecho/mcp#3](https://github.com/cubicecho/mcp/issues/3)

# [0.12.0](https://github.com/cubicecho/agent-router/compare/v0.11.1...v0.12.0) (2026-12-04)

### Features

* **agents:** pass the app's artifact tool to the run's loop ([3bc271c](https://github.com/cubicecho/agent-router/commit/3bc271ccd2e390c96ef02c1956830caabde80218))

## [0.11.1](https://github.com/cubicecho/agent-router/compare/v0.11.0...v0.11.1) (2026-12-04)

### Bug Fixes

* **agents:** take an app tool named record_artifact ([6597256](https://github.com/cubicecho/agent-router/commit/6597256936b603e6a7bac4b843ff205c28fa93fe))

# [0.11.0](https://github.com/cubicecho/agent-router/compare/v0.10.1...v0.11.0) (2026-12-04)

### Features

* pass a tool's questions up through agents and workers to the caller ([f0e7705](https://github.com/cubicecho/agent-router/commit/f0e77052174aa52d86180dc8f0a2ce7483b4d6f3))

## [0.10.1](https://github.com/cubicecho/agent-router/compare/v0.10.0...v0.10.1) (2026-12-02)

### Bug Fixes

* place a run only on a worker whose host has its model's provider ([a60810c](https://github.com/cubicecho/agent-router/commit/a60810cd28ff4ae7169fc2e734df72df75a6c88f))

# [0.10.0](https://github.com/cubicecho/agent-router/compare/v0.9.0...v0.10.0) (2026-12-02)

### Features

* place each run on a worker that offers its agent's model ([7e43f77](https://github.com/cubicecho/agent-router/commit/7e43f770bd7a9f7e6991f1f02ffd62b85ce7a519)), closes [#19](https://github.com/cubicecho/agent-router/issues/19)

# [0.9.0](https://github.com/cubicecho/agent-router/compare/v0.8.0...v0.9.0) (2026-12-02)

### Features

* record the model each run called, and the model a worker's own loop calls ([47e44a9](https://github.com/cubicecho/agent-router/commit/47e44a93543d364fabab4ea5dcf2a1b0e83ade4f)), closes [#15](https://github.com/cubicecho/agent-router/issues/15)
* **worker:** warn when the machine it reports is a container's id ([584393d](https://github.com/cubicecho/agent-router/commit/584393da2e5a8e88ff046e8368b69e1870fa638d)), closes [#16](https://github.com/cubicecho/agent-router/issues/16)

# [0.8.0](https://github.com/cubicecho/agent-router/compare/v0.7.0...v0.8.0) (2026-12-02)

### Features

* turn a worker on or off, local included ([9f8fb5a](https://github.com/cubicecho/agent-router/commit/9f8fb5ad9b4feb8bccd354ba568b99fa494d3cd5))

# [0.7.0](https://github.com/cubicecho/agent-router/compare/v0.6.0...v0.7.0) (2026-12-02)

### Features

* list each provider's models on /graphql ([6992b73](https://github.com/cubicecho/agent-router/commit/6992b73d80325fe50ed309ef9b50b85d3d64275a))

# [0.6.0](https://github.com/cubicecho/agent-router/compare/v0.5.0...v0.6.0) (2026-12-02)

### Features

* allow introspection in production with SECURE_LOCAL_NET on ([4762fb7](https://github.com/cubicecho/agent-router/commit/4762fb7e614087d7f2fe0a2e58c154ce3b6a180b))
* set the standalone host's providers on /graphql ([2b8e2bd](https://github.com/cubicecho/agent-router/commit/2b8e2bd03e91bed73e84783f214d721c1e2e1ffe))

### BREAKING CHANGES

* AGENT_ROUTER_PROVIDERS is gone. Add each provider with setProvider on /graphql, and set
  AGENT_ROUTER_SECRET_KEY to store a provider's key.

# [0.5.0](https://github.com/cubicecho/agent-router/compare/v0.4.1...v0.5.0) (2026-12-02)

### Features

* end open event streams cleanly at shutdown ([f6b1339](https://github.com/cubicecho/agent-router/commit/f6b13397b45219b590c6ccae5f596d5ba0dc843f))

## [0.4.1](https://github.com/cubicecho/agent-router/compare/v0.4.0...v0.4.1) (2026-12-02)

### Bug Fixes

* wait for a stopping agent-router's lock, with server-kit's lock ([aebb4cc](https://github.com/cubicecho/agent-router/commit/aebb4cce74f695d9fe28e480466c02412e73f884))

# [0.4.0](https://github.com/cubicecho/agent-router/compare/v0.3.0...v0.4.0) (2026-12-02)

### Bug Fixes

* survive a dropped Postgres connection, and stop when the lock's drops ([24d6c82](https://github.com/cubicecho/agent-router/commit/24d6c82dca950e5b78a48e24146f1897836392d9)), closes [#5](https://github.com/cubicecho/agent-router/issues/5)

### Features

* run on Postgres 18, on postgres-js 4, with server-kit's database boot ([3371918](https://github.com/cubicecho/agent-router/commit/33719186f052dbb9a81a90f5d2ac44bbeed912a8))

### BREAKING CHANGES

* Postgres 18 or later is required, and the compose
  files mount the volume at /var/lib/postgresql. Upgrade a Postgres 17
  volume before starting this version, as _agents/docs/01-install.md
  describes.

# [0.3.0](https://github.com/cubicecho/agent-router/compare/v0.2.0...v0.3.0) (2026-11-30)

### Features

* **worker:** ship agent docs in the package ([fd5b751](https://github.com/cubicecho/agent-router/commit/fd5b7510fb863e19f37433d0675a9a6f9089330b))

# [0.2.0](https://github.com/cubicecho/agent-router/compare/v0.1.0...v0.2.0) (2026-11-27)

### Features

* **worker:** publish the worker to npm as a library and a command ([de4d823](https://github.com/cubicecho/agent-router/commit/de4d823cdc1599411a5d594c33f2fc5f9dc62bb0))

# [0.1.0](https://github.com/cubicecho/agent-router/compare/v0.0.0...v0.1.0) (2026-11-27)

* feat(worker)!: name the worker agent-router-worker, with AGENT_ROUTER_* variables ([be5673c](https://github.com/cubicecho/agent-router/commit/be5673c0fa2ceb108ed9c7c4003626eb60fc6a9b))

### BREAKING CHANGES

* the worker reads AGENT_ROUTER_URL and AGENT_ROUTER_WORKER_KEY instead of AI_ROUTER_URL and
  AI_ROUTER_WORKER_KEY, and installs as agent-router-worker.
