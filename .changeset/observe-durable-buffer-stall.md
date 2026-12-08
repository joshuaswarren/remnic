---
"@remnic/core": patch
"@remnic/cli": patch
Stability: stable
---

Observe no longer stalls for sessions held by a buffer-drain claim. A hand-in whose inbox has grown past 8 MB now folds the inbox into the claim body first (inside the claim lock the hand-in already holds) and re-stamps the hand-in memo, so an inbox can no longer grow by a whole buffer after every daemon restart: production inboxes reached 515-749 MB, which put every observe for the session behind a multi-second claim-lock fold (16-27 s `durable-bufferMs`, past the 25 s client timeout) and past V8's max string length, where `remnic buffer drain --fold-inboxes` and every `claims.load` failed forever with "Invalid string length". Inbox reads now stream line by line through a new optional `BufferFileIo.readChunks` (secure-store decrypts and decodes in slices; plain stores stream off disk), so no reader ever materializes an inbox as one string, and `--fold-inboxes` folds every foldable claim and reports the claims it had to skip (name + error, exit 1) instead of aborting on the first bad one. Hand-in digests are memoized per turn object, so a steady-state observe for a claimed session no longer re-hashes the whole live entry.
