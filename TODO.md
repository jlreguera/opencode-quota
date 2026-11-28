# TODO

## Planned improvements

- [ ] Make data freshness visible beyond rate-limit errors: show when usage was
  last updated, distinguish stale data after a failed refresh, and indicate when
  an expected reset has passed but fresh usage has not yet been retrieved.
- [ ] Improve diagnostics: distinguish missing credentials, expired sessions,
  provider rate limits, network failures, and unrecognized provider responses.
  Give a short, actionable explanation where possible.
- [ ] Improve resilience to unofficial endpoint changes with synthetic response
  fixtures covering missing fields, new quota windows, unexpected percentages,
  and error responses. Represent unknown usage as unavailable, never as 0% used.
- [ ] Add a typecheck and unit tests for the footer layout chooser, including
  width boundaries, warning priority, wide labels and empty/failed services.
- [ ] Select the footer style from fixed-width fields or width bands so a
  changing ETA or percentage does not reflow the line at a fixed width.
- [ ] Verify the footer with session tabs that use different models; it
  currently follows the focused composer's model.

## Research

- [ ] Investigate automatically resuming a conversation interrupted by exhausted
  provider quota after its reset, with a small grace period (for example, two
  minutes). Determine what OpenCode exposes for detecting the interruption,
  scheduling a resume, and continuing the correct conversation. Consider multiple
  quota windows, verifying that quota is available again, and avoiding duplicate
  resumes or resuming after the user has cancelled or continued manually.

## Ideas

- Optional notifications when usage crosses configurable thresholds, once per
  threshold and quota window.
- Choose between used and remaining quota. The compact view now keeps the most
  used windows automatically; manual window selection remains open.
- Manually refresh the current provider, clearly indicating fresh results,
  cached results, or the required wait, while respecting provider retry limits.

## Deferred

- Revisit stricter debug redaction later in development. Keep the current
  behavior during this early development phase.
