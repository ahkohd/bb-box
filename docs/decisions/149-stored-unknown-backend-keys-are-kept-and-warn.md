# 149: Stored unknown backend keys are kept and warn

Status: accepted, 25 December 2026. Extends [029](029-configuration-is-one-checked-document.md).

## Context

After a downgrade to an older BB Box, a backend key written by the newer version
is unknown to the older drivers. `readFields` and `readBackend` rejected every
unknown key as an error, which stopped every configuration save until the key
was removed.

Using positional ordinals (`fields.#N`) to hide unknown key names broke on
kept keys when declared secret fields were merged into exports, because the
ordinal in `checkDocument` could point at a live field such as `token`.

## Decision

- `readDraft` receives the stored document and stored secrets. An unknown key
  already held in storage with the same JSON value (object key order ignored)
  is kept unchanged and never passed to drivers (`backendPart` and
  `driver.several`). This covers backend object keys, backend `fields`, host
  object keys, host `fields`, and stored unknown secret fields (exported as
  `{ "set": true }` and kept in `secrets`).
- `checkDocument` reports each kept unknown key as a warning (`warning: true`)
  using its real path and key name, never its value, saying it is kept, not
  used, and that a newer version may have written it. Warnings do not block
  saves or mark backends as failing or unfinished.
- New unknown keys and stored unknown keys whose value changes stay refused
  with `blocks: true`, even on an off backend with no boxes, and keep their
  names hidden through `src/core/problems.ts` because they may hold a mistyped
  secret.
- `withoutSecretVersions` and the backend page's copy action strip `version`
  only from declared secret fields and stored `unknownSecretFields`, keeping
  secret-shaped plain JSON intact.
- `bb box config check` lists omitted stored unknown keys that `config apply`
  would remove, by real key name and without values, excluding retired fields
  and omitted `unknownSecretFields`.
- `bb box backend set <id> --unset <key>` removes a stored unknown field of the
  backend (plain or secret); `bb box backend host set` does the same for a host
  field. Other unknown keys go by applying an edited file with
  `bb box config apply`.
- Retired fields keep their existing behaviour and are dropped without warnings.

## Consequences

- Downgrading no longer blocks unrelated configuration changes, and upgrading
  again reads the kept value as its own setting.
- Plain values of kept unknown fields appear in `bb box config show --json`,
  which is the export; plain `bb box config show` hides their values.
- Keys outside `backends` remain refused as before.
