<!--
@license
Copyright (c) rljson

Use of this source code is governed by terms that can be
found in the LICENSE file in the root of this package.
-->

# Name the cloud site key `siteId`

## Motivation

- `CloudConfig.tenantId` carries the key that identifies a site towards the
  cloud coordinator. The key names a site, so the API now says so
- Renaming a public field must not break existing configurations, client
  implementations or deployed coordinators

## Strategy

- Add `CloudConfig.siteId` and keep `tenantId` as a deprecated alias
- Resolve the key once, in the `CloudLayer` constructor
- Rename only the TypeScript API; keep the wire format as it is

## Implementation: `siteId` in config, client and layer

- `siteId` is read first; `tenantId` is read only when `siteId` is absent
- Both given with different values make the constructor throw: which one was
  meant cannot be told, and a wrong key would register the node with another
  site
- `CloudHttpClient` calls the last parameter of `register`, `poll` and
  `reportProbes` `siteId`. Position and type are unchanged, so existing
  implementations keep compiling
- The default client still sends the key as `tenantId`: in the body of
  `/register` and `/probes` and in the query of `/peers`, because deployed
  coordinators read it under that name
- Tests cover forwarding, the deprecated fallback, equal and differing values
  and the wire name; README and architecture notes describe the key

## Dependency updates

- Development dependencies only: `typescript-eslint` 8.75, `globals` 17.15,
  `eslint-plugin-jsdoc` 65.7, `vite` 8.4.2. No change at runtime

## Open Points

- `tenantId` stays in `CloudConfig` until a later major version removes it
- The wire name stays `tenantId`; renaming it needs coordinators that read
  `siteId`
