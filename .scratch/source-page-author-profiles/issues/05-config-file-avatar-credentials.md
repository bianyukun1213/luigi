# 05: Allow avatar storage credentials in the configuration file

**What to build:** Accept an optional `avatarStorage.credentials` object in the JSON configuration for operators whose S3-compatible bucket is private for uploads while its objects stay publicly readable through `publicBaseUrl`. `accessKeyId` and `secretAccessKey` are required non-empty strings when the object is present, and `sessionToken` is optional. Configuration-file credentials take precedence over the existing `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` and optional `AWS_SESSION_TOKEN` environment fallback; env-only deployments keep working when the object is omitted or `null`. Malformed credential settings fail startup naming the setting path and never echo a secret value. Update the configuration example, README, deployment guide and ADR-0019.

**Blocked by:** None (the avatar storage feature is implemented)

**Status:** done

- [x] `avatarStorage.credentials` parses and validates `accessKeyId`, `secretAccessKey` and optional `sessionToken` with setting-named errors and no secret echo.
- [x] Config-file credentials take precedence and are not mixed with environment values; absent or `null` credentials keep the environment fallback and its existing errors.
- [x] A configured service starts without AWS environment variables and the SDK-signed upload uses the config-file credentials, including the optional session token, without leaking them into logs.
- [x] Example configuration, README, deployment guide and ADR-0019 describe both credential sources and their precedence.

## Comments

Implemented on `main` so a private upload bucket can be configured entirely in the
JSON file while public image URLs still resolve through `publicBaseUrl`.
