# ADR-0044: Shared silo account access and credential handoff

## Status

Accepted. Clarifies the account eligibility used by ADR-0032 and the connected
account checks in ADR-0038, and keeps ADR-0042's enabled-extension rule.

## Context

The work that can call a silo each carried its own version of "this account can
work": polling checked the extension and two account flags, avatars and author
refresh checked three fields and decrypted separately, registration
reconciliation had its own predicate, promotion checked for an empty credential
while source-page refresh checked all three fields. The administrator HTTP
module owned the copy that the extension interface re-exported.

Those checks were close but not the same. Polling accepted an account whose
credential was empty. Decryption failures were written back by some workers
after different reload checks, left unmarked by registration reconciliation,
and not written at all by read-only paths. The workers also differ for good
reasons: polling has due times, avatars keep or discard durable jobs, author
refresh has cooling and concurrency, and an extension without single-item fetch
may promote stored data without any credential.

## Decision

### Connection is an account fact

**Connected** means a stored silo account has a non-empty credential, no
disabled mark and no recorded credential error. The rule reads stored fields
only: it does not decrypt the credential, call the silo or inspect the extension
registry. `siloAccountConnection` and `isAccountConnected` live in the core
domain and are re-exported through the extension interface. The Admin JSON API
`connected` field, history-import account selection and extension views keep
this meaning. An account of a disabled extension remains connected, and its
records stay available.

### One core access module

`SiloAccountAccess` is the core module for silo-facing work. It holds the
repository, the enabled-extension registry, the credential cipher and the
logger. Its interface has three operations:

- assess one account, returning the usable account and its extension or a
  reason it is unavailable;
- list usable candidates in repository order without decrypting credentials;
- hand out a credential for one account.

The shared account gate requires an enabled extension and a connected account.
Each workflow keeps the rest: due times, in-flight and cooling checks,
single-flight, extension capabilities, explicit account selection and whether
unavailable work is skipped, deferred or retained. A worker that starts without
any account still keeps its own terminal rules, such as the avatar job for a
deleted account being discarded. The common gate now treats an empty credential
as unusable in polling too and excludes such an account from the next poll due
time.

Promotion keeps ADR-0030's exception: an extension that explicitly has no
single-item fetch continues from stored data without requesting a credential.
Registration and polling for an enabled extension still use the shared gate.
History import validates stored connection state and imports observations that
are already in memory; it does not decrypt a credential.

### A credential is handed out at the point work starts

`credentialFor` reads the latest account before every silo call, checks the
extension and connection again, then decrypts. Work that has received a
credential may finish; the next attempt checks again. A source-page refresh may
pass its cancellation signal to the handoff.

When decryption fails, the module rereads the account. If a reconnect replaced
the ciphertext, it retries with the new value. If the stored ciphertext is
unchanged, it records `credentialError` only through a repository conditional
write that matches both the account id and that ciphertext, so a concurrent
reconnect cannot be overwritten. A recorded fault makes the handoff return
unavailable without another decryption attempt. Every caller that decrypts a
credential uses this module, including startup registration reconciliation.

If the conditional write itself fails, the module logs the storage failure and
still returns the credential as unavailable. The work does not call the silo;
the account remains unmarked and a later attempt tries again. Read-only
availability checks never decrypt or write.

## Consequences

The duplicate local predicates, decryption loops and admin HTTP ownership are
removed. The repository gains one conditional credential-error write; its
stored shape and schema version are unchanged. Registration reconciliation
starts marking accounts whose stored credential cannot be decrypted, and
polling stops selecting accounts with an empty credential. The documented
disabled-extension, in-flight-completion and credential-free-promotion outcomes
remain. Promotion through a supporting extension now also defers for a disabled
or credential-errored account, which the former empty-credential check missed.
