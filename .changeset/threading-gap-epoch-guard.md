---
"@remnic/core": patch
Stability: stable
---

Threading's gap check now fails closed on an unparseable timestamp (`new Date(...).getTime()` → NaN starts a fresh thread instead of gluing an unrelated turn onto the current one) and compares `lastTurnTimestamp` against `null` explicitly, so a turn exactly at the epoch (`0`, falsy) can no longer silently disable gap detection for the next turn. A NaN timestamp also no longer seeds `lastTurnTimestamp`, which would have suppressed gap detection for the following turn.
