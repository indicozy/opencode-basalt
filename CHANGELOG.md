# Changelog

## 0.1.1

- Remote servers get 5 seconds per request; localhost and 127.0.0.0/8 keep 1 second.
- A model whose tool support was learned is asked again after it is unloaded and loaded.
- A failed model is listed only if it was listed before, so a refused model stays hidden.
- A hung OpenCode call gives up after 10 seconds, so the plugin keeps refreshing.
- Context sizes below 1024 or not whole numbers are ignored.
- At most 200 models per server; ids with control characters or over 200 characters are skipped, and duplicate ids and effort names are dropped.
- A base URL without /v1 is not used.
- A model id listed by two servers shows its provider id in the name, for example "Qwen (basalt-b)".

## 0.1.0

First version.
