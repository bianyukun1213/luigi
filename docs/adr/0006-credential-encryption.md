# ADR-0006: Credentials are encrypted at rest with a versioned key

## Status

Superseded by ADR-0011.

## Context

With multi-user status, every silo account carries a credential: an OAuth token, or a long-lived bot token. These are bearer credentials — possession is sufficient to act as the user on that application. A database backup, a copy for debugging, or a filesystem snapshot would otherwise expose all of them at once.

The applications differ in credential shape. Some issue a token through a redirect flow; others are configured by pasting a bot token that never expires. The interface has to accommodate both without the core learning which is which.

## Decision

Credentials are encrypted with AES-256-GCM before storage. The key comes from an environment variable. Ciphertext carries a key version, and the configuration may hold several keys at once — exactly one for encryption, the rest accepted for decryption only. Rotation is: add a new key, re-encrypt in the background, remove the old key.

The extension declares the shape of its own credential flow; the core supplies flow templates (redirect, paste-a-token, paste-a-bot-token) and renders the appropriate one.

## Consequences

Rotation is a background operation rather than a service interruption. Without the key version, changing the key would mean invalidating every stored credential and requiring every user to re-authorize.

Declaring the flow shape is what keeps a redirect-based silo and a bot-token silo out of each other's way; the alternative puts a silo-name conditional in the core, which is the defect ADR-0002 exists to prevent.

The environment variable is preferred over a key file because a key file tends to be backed up alongside the database it protects.

## Alternatives considered

**Plaintext storage relying on filesystem permissions.** Rejected: it makes a routine backup into a full credential disclosure.

**Envelope encryption with a master key wrapping per-record data keys.** Rejected as solving a problem that does not arise here — the master key cannot be rotated without a restart anyway, and re-encrypting every credential during a restart is not expensive at this scale.

**Not storing credentials, re-authorizing on each use.** Rejected because polling runs when no user is present.
