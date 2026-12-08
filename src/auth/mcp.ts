import { createRemoteJWKSet, customFetch, jwtVerify } from "jose";
import type { JWTVerifyGetKey } from "jose";

export type Principal = { key: string; subject?: string };
type OAuthConfig = {
  issuer: string;
  jwks: string;
  resource: URL;
  scope: string;
  algorithm: string;
  typ?: string;
};
type AuthResult =
  { principal: Principal } | { status: 401 | 403; challenge: string };

export class McpOAuth {
  private readonly key: JWTVerifyGetKey;
  readonly metadataUrl: string;
  readonly metadata: {
    resource: string;
    authorization_servers: string[];
    scopes_supported: string[];
    bearer_methods_supported: string[];
  };

  constructor(
    private config: OAuthConfig,
    key?: JWTVerifyGetKey,
  ) {
    this.key =
      key ??
      createRemoteJWKSet(new URL(config.jwks), {
        timeoutDuration: 3000,
        cooldownDuration: 30_000,
        cacheMaxAge: 300_000,
        [customFetch]: (url, options) =>
          fetch(url, { ...options, redirect: "error" }),
      });
    this.metadataUrl = new URL(
      `/.well-known/oauth-protected-resource${config.resource.pathname}`,
      config.resource,
    ).href;
    this.metadata = {
      resource: config.resource.href,
      authorization_servers: [config.issuer],
      scopes_supported: [config.scope],
      bearer_methods_supported: ["header"],
    };
  }

  async authorize(header: string | undefined): Promise<AuthResult> {
    const base = `Bearer resource_metadata="${this.metadataUrl}", scope="${this.config.scope}"`;
    if (!header) return { status: 401, challenge: base };
    const value =
      header.length <= 12_000
        ? /^Bearer ([\w.-]+)$/i.exec(header)?.[1]
        : undefined;
    if (!value)
      return { status: 401, challenge: `${base}, error="invalid_token"` };
    try {
      const { payload } = await jwtVerify(value, this.key, {
        issuer: this.config.issuer,
        audience: this.config.resource.href,
        algorithms: [this.config.algorithm],
        requiredClaims: ["iss", "aud", "sub", "iat", "exp"],
        clockTolerance: 5,
        typ: this.config.typ,
      });
      const subject = payload.sub;
      if (
        !subject ||
        subject.length > 255 ||
        (payload.token_use !== undefined && payload.token_use !== "access") ||
        (payload.iat ?? 0) > Date.now() / 1000 + 5
      )
        throw new Error();
      const scope =
        typeof payload.scope === "string" ? payload.scope.split(/\s+/) : [];
      const scp =
        typeof payload.scp === "string"
          ? payload.scp.split(/\s+/)
          : Array.isArray(payload.scp)
            ? payload.scp
            : [];
      if (![...scope, ...scp].includes(this.config.scope))
        return {
          status: 403,
          challenge: `${base}, error="insufficient_scope"`,
        };
      return {
        principal: {
          key: JSON.stringify([this.config.issuer, subject]),
          subject,
        },
      };
    } catch {
      return { status: 401, challenge: `${base}, error="invalid_token"` };
    }
  }
}
