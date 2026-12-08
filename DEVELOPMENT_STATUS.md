# Development status

## 2026-12-08

The read-only service is implemented. Its primary transport is Streamable HTTP with both the MCP 2026-07-28 protocol and legacy 2025 clients supported by the official TypeScript SDK. The same tools can run over stdio. The external authorization server owns OAuth login and token issuance. MCP validates issuer, audience, expiry, signature, scope and subject locally. Threads credentials are independent of MCP identity and delegated grants are bound to a verified subject.

### References

- AvianJay/fzthreads at `f8c50fe8ab3211f91fa2eccc875484c0151a2e0e` uses public web pages, Relay persisted queries, legacy GraphQL and optional shared Instagram credentials. Its rich payload structures, anonymous post-query configuration and parser conventions were adapted. This service uses the logged-out web surface and leaves password login, access-challenge fallbacks and Discord rendering outside its implementation.
- quinnjr/threads-mcp at `d72ef08bf8a64ff20cc293a9e68c509c6af0186b` uses an app-scoped official Graph client, OAuth exchange for an operator, a TTL cache, token-bucket limiter and a stdio server. Its official client structure and cache/limiter designs informed this implementation. OAuth settings here are separate for the MCP resource server and Threads provider, and only read edges are called.
- Both are MIT licensed. See [THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES).

### Upstream and client coverage

| Area                               | Status                                                                                                                                                                                                                                                                                                  |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Anonymous Threads                  | Live upstream requests returned rich post data, username and profile search, keyword search, a public profile timeline with a working native continuation, direct replies, and ancestors for a public reply.                                                                                            |
| Public search and reply pagination | Some logged-out edges report further entries without a continuation cursor. The MCP exposes paging within their visible snapshots and flags additional upstream data when reported. Official discovery and the public timeline use upstream cursors where present.                                      |
| MCP Inspector                      | Legacy Inspector initialized the local HTTP server, discovered annotated tools and schemas, and read live public post, profile and keyword results. Some live calls timed out through the execution network.                                                                                            |
| Automated tests                    | 17 passing tests. The real HTTP MCP stack is exercised with the 2026-07-28 and 2025 protocols and mocked upstreams. Coverage includes output schemas, citations, JWT claims, pagination isolation, normalization, private/deleted handling, cache behavior, SSRF checks and upstream failure semantics. |
| Official Graph API                 | Fixtures and mocked HTTP cover public discovery and errors. A live Meta token and app with the required grants are needed to prove authorized behavior against Meta.                                                                                                                                    |
| User reply timeline                | Available only through a matching delegated Graph account with `threads_read_replies`, and each returned post needs logged-out visibility proof.                                                                                                                                                        |
| Trending and incoming quote lists  | No reliable, verified public provider. These operations are omitted from tool discovery. Individual quoted and reposted posts are normalized when upstream provides them.                                                                                                                               |
| Hosted OAuth and connector         | Local verifier and discovery were tested with signed tokens. A real deployed HTTPS resource, configured IdP, ChatGPT plugin connection, and Meta app are still needed for end-to-end hosted acceptance.                                                                                                 |

The public web provider relies on undocumented operations that Threads may change. It stops on upstream challenges, reports ambiguous absence as `UNAVAILABLE`, and exposes its bounded snapshots as such. Missing counts and fields remain omitted. Reverse proxy and tunnel setup are described in [deployment.md](docs/deployment.md).
