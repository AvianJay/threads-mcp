# threads-mcp

A read-only, self-hosted MCP server for researching public Meta Threads content. It serves Streamable HTTP at `/mcp` with OAuth authentication by default and supports stdio for a local client. It uses the official MCP TypeScript SDK v2 with legacy 2025-era client compatibility.

## Run locally

Requires Node.js 24 or newer.

```bash
npm ci
npm run build
MCP_AUTH_MODE=public npm start
```

The local URL is `http://127.0.0.1:3000/mcp`. Public mode is an explicit setting. See [deployment](docs/deployment.md) for Docker Compose, external OAuth, Nginx and Cloudflare Tunnel configuration.

## Connect a client

| Client        | Connection                                                                                                                                                                                                                                |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ChatGPT       | On the web, open **Plugins → + → Add custom MCP server**. Enter the deployed HTTPS URL ending in `/mcp`, configure OAuth, and authorize the plugin. Open a chat and select the plugin to exercise its tools. Workspace permissions apply. |
| Claude Code   | `claude mcp add --transport http threads https://threads-mcp.example.com/mcp`, then open `/mcp` to authenticate.                                                                                                                          |
| Claude web    | In **Settings → Connectors**, add a custom connector using the HTTPS URL and complete its authorization prompt.                                                                                                                           |
| Codex         | `codex mcp add threads --url https://threads-mcp.example.com/mcp`, then `codex mcp login threads` if the CLI requests sign-in.                                                                                                            |
| MCP Inspector | Run `npx @modelcontextprotocol/inspector` from this checkout. Select Streamable HTTP and enter the local or deployed `/mcp` URL.                                                                                                          |

Local stdio clients can launch `node /absolute/path/to/threads-mcp/dist/index.js --stdio`. The subprocess's access is determined by its local environment. Configure credentials through the process's environment or a mounted token file. For command-line Inspector testing, use the repository's `npx mcpdo` with `connect --era modern http://127.0.0.1:3000/mcp`, then `tools/list` and `tools/call get_capabilities`. Select `--era legacy` to check initialize-based clients.

## Tool coverage

| Tool                        | Public web provider                                                                                     | Official API, when configured                                                                                                       |
| --------------------------- | ------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `search_posts`, `search`    | Keyword, relevance/latest, dates and cursors within the visible result snapshot.                        | `/keyword_search` with `threads_keyword_search`. Preferred when configured.                                                         |
| `search_profiles`           | Username and display-name search within the visible snapshot.                                           | Exact username lookup via `profile_lookup` when web search is disabled.                                                             |
| `get_post`, `fetch`         | Canonical or share URL, shortcode or numeric media ID, with rich content where Threads makes it public. | Public search and timeline results provide source IDs. Use the web provider to resolve arbitrary URLs and cite sources.             |
| `get_profile`               | Exact username lookup.                                                                                  | `/profile_lookup` with `threads_profile_discovery`. Preferred when configured.                                                      |
| `get_user_posts`            | See [development status](DEVELOPMENT_STATUS.md) for current coverage.                                   | `/profile_posts` with `threads_profile_discovery`, subject to Meta’s account eligibility and app access requirements.               |
| `get_replies`, `get_thread` | Public conversation information when the web surface returns it.                                        | Delegated token with `threads_read_replies`, subject to Meta’s ownership restrictions and independent logged-out visibility checks. |
| `get_user_replies`          | See [development status](DEVELOPMENT_STATUS.md) for current coverage.                                   | Delegated account’s reply history. Replies must also be independently visible without login.                                        |
| `get_capabilities`          | Reports configured providers and known coverage.                                                        | Configured grants are checked again by Meta when a request runs.                                                                    |

A source ID has the form `threads:<shortcode>`, independent of the provider. Sources use canonical `https://www.threads.com/@username/post/shortcode` URLs. OpenAI-compatible `search` and `fetch` include the documented structured result and identical JSON text. Example prompts:

- Find recent Threads posts discussing Taiwan rail delays. Compare recurring explanations and cite original posts.
- Read `https://www.threads.com/@threads/post/DCkkKl_OGb1` and summarize its visible conversation.
- Show public posts by `@threads` and explain which metrics are available.

The tool result marks previews and visible snapshots. Omitted fields are unavailable. Zero counts and confirmed empty collections are meaningful within the stated coverage. Upstream failures, authorization, rate limits, and upstream-confirmed private or deleted resources produce distinct errors. When Meta leaves the reason ambiguous the server reports `UNAVAILABLE`. The server treats all returned Threads content as untrusted text.

## Meta API credentials

Create a Meta app with the Threads use case and obtain a Threads user access token with `threads_basic`. The Graph API Explorer can issue a test token. For production use Meta's authorization-code flow, exchange for a long-lived Threads token and rotate it before expiry. Advanced access and app review may be required for `threads_keyword_search` and `threads_profile_discovery`. See Meta’s [access token guide](https://developers.facebook.com/documentation/threads/get-started/get-access-tokens-and-permissions) and [official API collection](https://www.postman.com/meta/threads/overview).

Set `THREADS_ACCESS_TOKEN_FILE` to a file containing the token, or `THREADS_ACCESS_TOKEN` through your secret manager. Set `THREADS_SCOPES` to the actual granted scopes. Shared credentials are used for public keyword search, public profile lookup and public timelines. For user-specific upstream grants, mount a private JSON file in the [example format](docs/threads-user-grants.example.json) and set `THREADS_USER_GRANTS_FILE`. Each entry binds a Threads token to a verified OAuth `sub` from your configured issuer. Delegated credentials are isolated per subject. The server does not accept end-user supplied Threads cookies or passwords.

## Development

```bash
npm run lint
npm run typecheck
npm test
npm run build
```

The public-web provider adapts FzThreads’s logged-out Relay and rich fragment parsing. The official Graph client, TTL cache and token-bucket design draw on quinnjr/threads-mcp. Transport, public data policies and tool contracts are implemented independently. See [third-party notices](THIRD_PARTY_NOTICES) and [development status](DEVELOPMENT_STATUS.md) for provenance and test coverage.
