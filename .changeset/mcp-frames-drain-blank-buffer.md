---
"@remnic/core": patch
---

fix: MCP stdio framer drains a buffer of only blank bytes instead of holding a phantom byte

nextHeader dropped leading blank bytes with buffer.subarray(findIndex(...)), but findIndex returns -1 when every byte is blank, and subarray(-1) keeps the last byte - so an all-blank buffer never drained, hasUnread stayed true, and a stream ending in whitespace held a byte forever. The -1 case now releases to an empty buffer; a real frame after a blank run still parses from clean state. Regression test pins the drain and the follow-on frame.
Stability: stable
