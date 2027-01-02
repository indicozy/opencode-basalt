# Security

## Supported versions

Security fixes go to the latest published version of `opencode-basalt` (currently the 0.2.x line).

## Reporting a vulnerability

Report vulnerabilities privately through [GitHub security advisories](https://github.com/indicozy/opencode-basalt/security/advisories/new). Please do not open a public issue for a vulnerability.

Include the version of the plugin, OpenCode and Basalt, the steps to reproduce it, and what an attacker could do. We will confirm the report, ask for details if needed, and tell you when a fix is ready.

## Threat model

`opencode-basalt` runs inside OpenCode and talks only to the Basalt servers the user configures in `opencode.jsonc`.

### What the plugin does

- **Read-only requests.** It calls `/health`, `/v1/models` and `/props` on each configured server. It does not load, unload, sleep, wake or change models, and it does not write to the Basalt server.
- **API key handling.** The key comes from the provider's `settings.apiKey` in the user's OpenCode config and stays in memory. It is sent as a bearer token to the `/v1` endpoints and to `/props`, never to `/health`, and the plugin never writes it to disk.
- **No reflected server text.** Errors are typed and use fixed local messages; raw response bodies and headers are not shown, logged or put into error messages. Response bodies that repeat a key are not passed through.
- **Bounded network access.** Redirects are rejected, response reads are limited in size, and every request has a deadline (1 second on loopback, 5 seconds on a remote host, or the configured `discoveryTimeoutMs`).
- **Validated addresses.** A `baseURL` must be `http` or `https`, end in `/v1`, and contain no credentials, query string or fragment. The plugin only talks to the default `http://127.0.0.1:8080` when there is no configured address and the workspace is local.

### What is out of scope

- A compromised OpenCode installation, OpenCode config or other plugin running in the same process.
- A malicious or compromised Basalt server. It already receives the configured key, and inference traffic (prompts and completions) does not pass through this plugin.
- Transport security. The plugin does not terminate TLS; use `https` when the server is not on your own computer or a trusted network.
- Model names, limits and variants served by Basalt beyond the validation the plugin applies before publishing them to OpenCode.

## Release and distribution

The plugin is distributed through this GitHub repository until a decision is made with the owner about publishing to npm.
