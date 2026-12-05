# Local servers: the tools a worker gives its runs

A worker's runs reach its built-in `workdir` server and each MCP server the `WORKER_CONFIG` file names. This page covers that file, the environment and folder a server starts with, how tools are named, questions a server asks, and what `workdir` offers.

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
- A server's name holds lowercase letters, digits, `.`, `-` and `_`, starts with a letter or digit, and is at most 64 characters. `workdir` is taken.
- Servers start once, with the worker. Restart the worker after editing the file.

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

## The built-in workdir server

| Tool | Takes | Answers |
| --- | --- | --- |
| `workdir__open_repo` | `repo`: `owner/name` on GitHub, `https://host/owner/name.git` or `git@host:owner/name.git` | `{ path, cloned, branch, head }` |
| `workdir__list_dir` | `path`, relative to the work root or absolute inside it, and `depth` (1 by default, at most 5) | the entries with type and size, and `truncated` past 500 |

`open_repo` clones to `<WORKER_ROOT>/<host>/<owner>/<name>` the first time, and after that returns the checkout as it is: it never fetches or resets. Git runs with the worker's whole environment and never prompts, so give a private repo's access to the worker's user, with an ssh key or a credential helper. Neither tool reaches outside the work root, symlinks included.
