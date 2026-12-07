# Local servers: the tools a worker gives its runs

A worker's runs reach each MCP server the `WORKER_CONFIG` file names, and nothing else of the worker's: it has no server of its own. This page covers that file, the work root in it, the environment and folder a server starts with, how tools are named, questions a server asks, and how an agent should work on a repo there.

- [The WORKER_CONFIG file](#the-worker_config-file)
- [The work root in the file](#the-work-root-in-the-file)
- [The environment a command server gets](#the-environment-a-command-server-gets)
- [The folder it starts in](#the-folder-it-starts-in)
- [When a server doesn't start](#when-a-server-doesnt-start)
- [Tool names](#tool-names)
- [Questions a server asks](#questions-a-server-asks)
- [Working on a repo](#working-on-a-repo)

## The WORKER_CONFIG file

```json
{
  "servers": {
    "files": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "/srv/notes"],
      "env": { "LOG_LEVEL": "warn" },
      "cwd": "~/notes"
    },
    "search": {
      "url": "http://127.0.0.1:9000/mcp",
      "headers": { "authorization": "Bearer secret" }
    }
  }
}
```

- A server has either `command`, with optional `args`, `env` and `cwd`, or `url`, with optional `headers`. Any other key refuses the file.
- A `command` server is started over stdio, as the worker's user, with no shell. A `url` server is reached over streamable HTTP.
- A `url` server is asked for MCP 2026-07-28 first, and one that doesn't speak it is reached with the 2025 handshake. A `command` server is started with the 2025 handshake, which every stdio server answers.
- A server's name holds lowercase letters, digits, `.`, `-` and `_`, starts with a letter or digit, and is at most 64 characters.
- Servers start once, with the worker. Restart the worker after editing the file.

The package ships `worker-config.example.json`, a git server, a filesystem server and GitHub's, which [Install and run](01-install.md#a-config-to-start-from) explains.

## The work root in the file

`${WORKER_ROOT}` in a server's `args`, `env` values, `cwd` or `url` becomes the work root, absolute: `WORKER_ROOT`, or `~/agent-router-work` when it is unset.

```json
{ "servers": { "files": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "${WORKER_ROOT}"] } } }
```

- It is the only name filled in. Any other `${...}`, such as `${GITHUB_TOKEN}`, refuses the file, naming where it is. The worker's environment is never read into the file, so write a server's tokens out in its `env`.
- `$WORKER_ROOT`, without braces, stays as it is, and so does `${WORKER_ROOT}` in `command`, in `headers` and in a name.

## The environment a command server gets

Only `PATH`, `HOME`, `LANG`, `TERM` and `USER` come from the worker's environment. Everything else comes from the server's own `env`, so put its tokens there:

```json
{
  "servers": {
    "github": {
      "command": "github-mcp-server",
      "args": ["stdio"],
      "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "ghp_..." }
    }
  }
}
```

## The folder it starts in

A relative `cwd` is relative to the folder that holds the config file, and `~` is the worker user's home. With no `cwd` the server starts in the worker's own current directory. `~` is read in `cwd` only, never in `command` or `args`.

## When a server doesn't start

A server that takes over 30 seconds to start, or to list its tools, is left out with a `[worker] leaving out the local server "<name>"` line, and the worker goes on without it. The same happens to a name that breaks the rule. The router shows what is there:

```graphql
{ workers { id name online localServers } }
```

When a server sends `notifications/tools/list_changed`, the worker lists its tools again and tells the router. Runs started after that see the new list.

## Tool names

The model sees `<server>__<tool>`, such as `files__read_file`. A character a function name may not hold becomes `_`, and a name past 64 characters is cut and ends in a hash. A call may take 15 minutes.

Every agent of a workspace on the worker reaches all the worker's servers. A request can narrow them with `agent_core.servers`, a list of server names. A router's server of the same name is used in place of the worker's.

## Questions a server asks

The worker tells its servers it can answer questions in form mode (MCP elicitation). A question goes to the router and on to whoever called the agent: the app or client at the top, through every agent between. Their answer comes back to the server, or a decline when no one there can answer. The 15 minutes a call may take stop while a question waits.

MCP doesn't say which call a question belongs to, so a server with two calls going at once has its questions declined.

## Working on a repo

With the example config, an agent clones, branches, commits and pushes with the `git` server's tools, reads and writes files with `files`, and opens pull requests with `github`. Every run of every workspace on the worker shares those servers and the work root, so agents keep to one convention:

- **Clone a repo once, to `${WORKER_ROOT}/<host>/<owner>/<name>`**, such as `/work/github.com/acme/widgets`, with `git__git_clone`. Fetch it, rather than clone it again, when it is there.
- **Do each run's work in its own worktree, at `${WORKER_ROOT}/wt/<branch>`**, made with `git__git_worktree` from that clone. Two runs on one repo then never share a checkout.
- **Pass `path` to every git tool, and never call `git_set_working_dir`.** The git server keeps one working directory for the whole worker, which every run would share.
- **Remove the worktree when the run is done**, pushed or not.

Write the convention into the agent's prompt, with the paths the worker has. For a worker whose `WORKER_ROOT` is `/work`:

```text
You work on code on a worker whose work root is /work.
- To work on a repo, clone it with git__git_clone to /work/<host>/<owner>/<name>, such as
  /work/github.com/acme/widgets. If it is already there, fetch instead of cloning again.
- Before changing anything, add a worktree for a new branch with git__git_worktree, at /work/wt/<branch>,
  and work only there. Other runs use the same clone at the same time.
- Pass path to every git tool. Never call git_set_working_dir.
- Commit and push your branch, then open a pull request with the github tools. Never push to main.
- When you are done, remove your worktree with git__git_worktree, whether or not you pushed.
```

A run that crashes leaves its worktree behind. Prune them when the worker starts, or on a timer, from the worker's machine:

```bash
for repo in "$WORKER_ROOT"/*/*/*/.git; do git -C "$(dirname "$repo")" worktree prune; done
```

`git worktree prune` forgets worktrees whose folders are gone; delete a stale folder under `${WORKER_ROOT}/wt/` first to drop it too.

Protect `main` on the repo, and give the bot's token only what pushing branches and opening pull requests needs, so an agent's mistake stays on its branch.
