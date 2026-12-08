# Fixture provenance

- `web-target.json` and `web-replies.json` use the media/viewer and GraphQL connection layouts observed in logged-out Threads requests on 2026-12-08. Public post bodies, account names, URLs, and metrics are replaced with fixture values. Credential-like fields, request metadata, tracking information and fetch tokens are removed. Nested, missing and private fields were added to exercise normalization and filtering.
- `official-page.json` follows Meta’s published keyword-search and media-object examples. Its values are synthetic and are suitable for mocked tests. No authorized Graph API response was captured.
