### Fixed
- Local provider (ADR-0066): an empty answer with `finish_reason: length` (a reasoning model that used all of `max_tokens`) fails as `Local API response truncated`, naming `max_tokens`, its value and `local_<stage>_max_tokens`, instead of `Unexpected local API response format`. Not retried. `LOCAL_SEED` is documented as a request the runtime may ignore (`gpt-oss:20b` does at T>0).
