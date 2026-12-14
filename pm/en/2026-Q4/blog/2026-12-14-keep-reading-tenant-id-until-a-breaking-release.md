<!--
@license
Copyright (c) rljson

Use of this source code is governed by terms that can be
found in the LICENSE file in the root of this package.
-->

# Keep reading tenantId until a breaking release

## Motivation

- 0.1.0 named the cloud site key `CloudConfig.siteId` and deprecated
  `tenantId`.
- A deployed configuration may carry a `cloud` block written by hand with
  `tenantId`. If the key were dropped, such a node would register at the
  coordinator without a key.
- So the old name has to keep working for a while, and everybody has to
  know how long.

## Strategy

- Change no code: `tenantId` is already read when `siteId` is absent, and a
  test covers it.
- Promise in the docs that it stays until a breaking release, and that the
  removal is announced in the changelog.

## Documentation

- The deprecation note of `CloudConfig.tenantId` says it is still read when
  `siteId` is absent and goes only in a breaking release.
- `README.public.md` says the same next to the site key, and that a
  configuration written with `tenantId` keeps its key.
- `README.architecture.md` notes it in the description of the cloud layer.
- `CHANGELOG.md` has the entry, and the section of 0.1.0 carries its
  version now.

## Dependency updates

- Only dev dependencies moved (`@types/node`, `eslint-plugin-jsdoc`).

## Open Points

- The removal of `tenantId` itself, in a later breaking release.
- The wire field stays `tenantId` as long as coordinators read it under
  that name.
