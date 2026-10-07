# 07: credential-encryption

**What to build:** The secrets `luigi` holds are unreadable to anyone who obtains the database without the key, and the key can be changed without disconnecting every user.

Each silo account's credential is stored encrypted, as is any session or authorization material `luigi` itself issues. Ciphertext carries a key version, and the configuration may hold several keys at once — exactly one used for encryption, the rest accepted for decryption only. Rotation is: add a key, re-encrypt in the background, remove the old key, with no user needing to re-authorize. A missing or malformed key fails at startup rather than at the first write.

**Blocked by:** 01, 02

**Status:** ready-for-agent

- [ ] A stored credential read directly from the database file is not usable as a credential
- [ ] A stored session or authorization value read directly from the database file is not usable to authenticate
- [ ] Decrypting a credential stored under an older key version succeeds while that key is still configured
- [ ] Running the rotation re-encrypts existing credentials so that removing the old key leaves everything decryptable
- [ ] Rotation does not require any user to re-authorize
- [ ] Starting with no key configured fails immediately with a message naming the variable
- [ ] Starting with a malformed or wrong-length key fails immediately
- [ ] A credential encrypted under an unknown key version produces a clear error rather than a corrupted value
