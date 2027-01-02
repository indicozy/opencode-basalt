# Changelog

## 0.2.0

- The plugin now uses `basalt-typescript-sdk` for the HTTP client, discovery, model normalization and `/props` answers. It is the first runtime dependency.
- A model that is unloaded and loaded again has its tool support asked again. When the model list is complete, cached answers for models that disappeared are dropped.
- A server configured in `opencode.jsonc` is kept when an OpenCode call fails with a transient error. Only a missing provider counts as unconfigured, so the plugin no longer falls back to the local address by mistake.
- An invalid API key now clears the server's model list; other errors keep the last good list.
- Discovery runs at most four servers at once, and `/props` requests are capped at four in flight.
- Response size, redirects and URL rules (no credentials, query or fragment; the `/v1` suffix is required) are handled by the SDK.

## 0.1.2

- Tested with Agnes 3.1 Flash and Basalt 0.12.0. The plugin itself did not change.
- The README explains why `opencode run --standalone` can say `Model unavailable`.

## 0.1.1

- If two servers have a model of the same name, both names now show the provider ID, for example `Qwen (basalt-b)`. Model IDs do not change.
- The plugin hides a model that Basalt failed to load, unless the model was already in the list.
- A remote server now has 5 seconds to answer. A server on the same computer still has 1 second.
- After a model is unloaded and loaded again, the plugin asks again whether it can call tools.
- If OpenCode does not answer the plugin within 10 seconds, the plugin tries again at the next check.
- A `baseURL` must end in `/v1`. The plugin ignores one that does not.
- The plugin ignores context lengths that are not whole numbers or are below 1,024, and reads at most 200 models from a server.
- The README explains how to switch the GPU mode from OpenCode.

## 0.1.0

First version.
