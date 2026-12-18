# 02: credential-encryption

**What to build:** Silo credentials are stored as ciphertext under one key. A credential is encrypted with AES-256-GCM using the single 32-byte key from `LUIGI_ENCRYPTION_KEY`, stored with no key version, and decrypted by the service only to hand it to the extension call that talks to the silo. There is no keyring, no second decryption key, no rotation command, and no background re-encryption. A missing, malformed, or wrong-length key fails immediately with a message naming `LUIGI_ENCRYPTION_KEY`. A stored credential that cannot be decrypted marks only its own silo account as needing its credential entered again, shows that reason and stops its polling, while every other account keeps working; reconnecting that account stores fresh ciphertext under the current key and clears the state.

**Blocked by:** 01 (single-user-core)

**Status:** ready-for-agent

- [ ] A credential stored through the repository is ciphertext; reading the SQLite file directly turns up no usable copy of the plaintext credential.
- [ ] Decrypting the stored value yields the original credential; two encryptions of the same credential differ, and the stored value carries no key version.
- [ ] A missing `LUIGI_ENCRYPTION_KEY`, a malformed key, and a wrong-length key each fail immediately with an error naming `LUIGI_ENCRYPTION_KEY`.
- [ ] When a stored credential cannot be decrypted, its account reports the credential-must-be-entered-again state and stops being polled; other accounts continue to poll and deliver.
- [ ] Re-running connect for that account clears the state and writes fresh ciphertext under the current key; the account polls again.
- [ ] Connecting the same account again with a replaced credential stores fresh ciphertext under the current key.
- [ ] No code path stores or carries a key version, a keyring, a second decryption key, or a rotation job.
