# Deploy threads-mcp

The server exposes MCP on `/mcp`, liveness on `/healthz`, readiness on `/readyz`, and OAuth discovery on `/.well-known/oauth-protected-resource/mcp`. Readiness reports whether the process is accepting requests. Threads upstream and IdP outages surface when the relevant call runs.

## Set up the identity provider

Deploy an OAuth 2.1 authorization server or use an existing one. Configure an API resource with these settings, substituting the real host.

| Setting                                           | Example                                                                                     |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Resource identifier and JWT access-token audience | `https://threads-mcp.example.com/mcp`                                                       |
| Issuer and JWKS URL                               | `https://auth.example.com` and `https://auth.example.com/.well-known/jwks.json`             |
| Access-token scope                                | `threads:read`                                                                              |
| Signing algorithm                                 | `RS256`                                                                                     |
| Grant                                             | Authorization code with PKCE `S256`                                                         |
| Client registration                               | A preconfigured OAuth client, Dynamic Client Registration, or a Client ID Metadata Document |

Publish RFC 8414 or OpenID discovery metadata and advertise `S256`. Configure the authorization server to honor the `resource` parameter at authorization and token exchange, and to issue **signed JWT access tokens** with the exact resource audience, `iss`, `sub`, `iat`, `exp`, and the authorized scope as `scope` or `scp`. Set `MCP_OAUTH_TOKEN_TYP=at+jwt` if your issuer uses the RFC 9068 header type. Use issuer identification where your IdP supports RFC 9207. Copy the exact redirect URI shown by each client, including ChatGPT’s connection-specific callback if applicable. JWT verification is local with cached JWKS. Set a short token lifetime in the IdP to limit the lifetime of revoked access. This server does not accept opaque access tokens or issue OAuth tokens.

Set up the IdP before enabling external traffic. Verify that both the OAuth discovery document and JWKS are publicly reachable over HTTPS. The exact `MCP_PUBLIC_URL` is part of the token’s audience, so changing the URL requires updating the IdP resource and reconnecting clients.

## Start the service

```bash
git clone https://github.com/AvianJay/threads-mcp.git
cd threads-mcp
cp .env.example .env
chmod 600 .env
# Fill in the public URL, issuer, JWKS URL, and a cursor key from openssl rand -hex 32.
docker compose up -d --build
curl -fsS http://127.0.0.1:3000/readyz
```

The compose port is loopback-only. Set `HOST_PORT` in the Compose environment to change the host port. For mounted credentials, add a Compose override such as:

```yaml
services:
  threads-mcp:
    volumes:
      - ./secrets:/run/secrets:ro
```

Set permissions so container UID 1000 can read only the intended secret files. Set `THREADS_ACCESS_TOKEN_FILE` and/or `THREADS_USER_GRANTS_FILE` to paths in that mount. Rotate files atomically and restart the service to load the replacement. No database is required. MCP transport is stateless, Meta grants live in mounted files, and caches, rate limits and access cooldowns live in memory per instance. Use one replica for predictable rate budgets. If deploying multiple replicas, share `MCP_CURSOR_KEY` and enforce a shared rate budget at the reverse proxy or split the configured per-replica quotas. Public mode keys callers by the socket peer, so reverse-proxied public clients share one IP bucket.

## Nginx reverse proxy

Place this location in your TLS virtual host for the configured MCP hostname. Preserve the original Host and allow long enough for bounded upstream calls. Use file permissions and the IdP to control access.

```nginx
location / {
    proxy_pass http://127.0.0.1:3000;
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header Connection "";
    proxy_buffering off;
    proxy_cache off;
    proxy_read_timeout 120s;
    client_max_body_size 64k;
}
```

The service validates `Host` and any supplied `Origin` against configuration. Skip proxy caching and authentication middleware on OAuth discovery. Configure the proxy’s access log to exclude credentials and request bodies.

## Cloudflare Tunnel

Run `cloudflared` on the same machine as the Compose service. Route a public HTTPS hostname to its loopback address. For a locally managed tunnel, use:

```yaml
tunnel: <TUNNEL_UUID>
credentials-file: /etc/cloudflared/<TUNNEL_UUID>.json
ingress:
  - hostname: threads-mcp.example.com
    service: http://127.0.0.1:3000
    originRequest:
      httpHostHeader: threads-mcp.example.com
  - service: http_status:404
```

Bind the hostname to the tunnel in Cloudflare and run `cloudflared tunnel --config /etc/cloudflared/config.yml run <TUNNEL_UUID>`. Configure the matching `MCP_PUBLIC_URL` and skip cache, browser challenges and an extra Cloudflare Access login for MCP and OAuth discovery paths. MCP still enforces OAuth at the application layer.

## Smoke tests and operations

```bash
curl -i https://threads-mcp.example.com/mcp
curl -fsS https://threads-mcp.example.com/.well-known/oauth-protected-resource/mcp
```

In OAuth mode the first request should return a 401 challenge with `resource_metadata`. The second should list the exact MCP URL and configured issuer. Tools report Meta authorization errors separately from client OAuth errors. For a provider challenge, inspect Meta access and configuration before restarting. After an upstream 429, the provider observes the cooldown and preserves the retry-after value. Tune `THREADS_TIMEOUT_MS` for individual upstream requests and `MCP_TOOL_TIMEOUT_MS` for the full tool response. Use a short `CACHE_TTL_SECONDS` for research on fast-moving discussions.
