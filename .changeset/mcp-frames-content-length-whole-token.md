@remnic/core
---

fix: MCP stdio framer rejects malformed Content-Length tokens instead of mis-framing the stream

nextHeader parsed the Content-Length value with bare parseInt: "12abc" read as 12 and "0x10" as 0, so a malformed header silently mis-framed the body and desynced every later frame in the stream. The length token now has to be a whole decimal run; malformed, missing, negative, and NaN lengths all drop the buffer exactly as before, and a valid frame after a malformed one parses from clean state.

Stability: stable
