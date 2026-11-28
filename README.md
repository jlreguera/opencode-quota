# OpenCode Quota

See your subscription usage and reset times for Claude, OpenAI, and OpenCode Go
in the OpenCode V2 terminal interface.

## Installation

Add the package to `opencode.jsonc`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["@jlreguera/opencode-quota"]
}
```

## Features

### Current model quota

Usage bars and reset times for the current model appear above the prompt:

![Example quota status above the prompt](docs/images/quota-status.svg)

The line adapts to the available width: it shortens the bars, then switches to
percentages with reset times, then to percentages, and finally keeps the most
used windows, down to one. An expiring reset-credit alert stays ahead of window
count; a rate-limit note is shown only when it does not cost a window. The line
never wraps; a notice is clipped to the available width and if no form fits the
line is hidden.

When the sidebar is open, the quota appears there instead:

![Example quota in the sidebar](docs/images/quota-sidebar.svg)

### All providers

Use `/quota` to view available quotas for all supported providers:

![Example quota dialog showing usage and reset times](docs/images/quota-dialog.svg)

### Display settings

Use `/quota-footer` to show or hide the quota footer and set an alert for
expiring OpenAI reset credits:

![Quota footer settings](docs/images/quota-footer.svg)

All examples show sample data. Responses are cached, and provider retry
intervals are respected.

Claude uses local Claude Code credentials; OpenAI and OpenCode Go use their
OpenCode connections. The plugin sends the relevant credentials to each
provider to retrieve usage. These endpoints are unofficial and may change or
stop working.

For debugging, set `OPENCODE_QUOTA_DEBUG=1` or the plugin option `debug: true`.
Each process writes samples and a request log in a new `quota-samples-*`
directory under the system temporary directory. Samples may contain sensitive
data despite redaction; inspect them before sharing and delete them when no
longer needed.

## License

[MIT](LICENSE)
