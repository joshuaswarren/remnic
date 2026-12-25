/**
 * Framing for the MCP stdio transport.
 *
 * The MCP spec sends one JSON message per line. Some clients send a
 * `Content-Length` header instead. `push` appends raw bytes. `next` returns one
 * frame at a time and `null` when the buffered bytes hold no complete frame
 * yet. A buffer whose first non-blank byte is `{` or `[` is read up to the next
 * newline. Any other buffer is a header block. Each form is bounded to
 * MCP_STDIO_MAX_FRAME_BYTES, so a peer cannot grow the buffer without limit.
 */
export const MCP_STDIO_MAX_FRAME_BYTES = 131072;

export type McpFrameForm = "header" | "line";

export type McpFrame =
  | { kind: "body"; text: string; form: McpFrameForm }
  | { kind: "too-large"; form: McpFrameForm };

const HEADER_PREFIX = "content-length:";

export class McpFrameReader {
  private buffer = Buffer.alloc(0);
  /** Body bytes of a refused oversized header frame that have not arrived yet. */
  private skipBytes = 0;
  /** True while the rest of a refused oversized line has not arrived yet. */
  private skipLine = false;
  /** Buffer length when `next` last stopped on an incomplete frame. */
  private waitingBytes = 0;

  push(chunk: Buffer): void {
    const dropped = Math.min(this.skipBytes, chunk.length);
    this.skipBytes -= dropped;
    let kept = chunk.subarray(dropped);
    if (this.skipLine) {
      const newline = kept.indexOf("\n");
      this.skipLine = newline < 0;
      kept = kept.subarray(newline < 0 ? kept.length : newline + 1);
    }
    if (kept.length > 0) this.buffer = Buffer.concat([this.buffer, kept]);
  }

  /** True when bytes arrived after `next` last examined the buffer. */
  hasUnread(): boolean {
    return this.buffer.length > this.waitingBytes;
  }

  next(): McpFrame | null {
    this.waitingBytes = 0;
    // A blank line carries no message. Skip it and read the next frame, so a
    // run of blank lines cannot stall the frames that follow in this buffer.
    for (;;) {
      const frame = this.isHeaderFrame() ? this.nextHeader() : this.nextLine();
      if (frame !== "blank") return frame;
    }
  }

  /** A line frame starts with `{` or `[`, as every JSON-RPC message does. Any other first byte starts a header block. */
  private isHeaderFrame(): boolean {
    const first = this.buffer.find((byte) => byte > 0x20);
    return first !== undefined && first !== 0x7b && first !== 0x5b;
  }

  private nextHeader(): McpFrame | null {
    // Blank lines before a header block carry no message; drop them so they
    // cannot end up inside the first header line.
    // isHeaderFrame() only calls this when a byte > 0x20 exists, so
    // findIndex cannot return -1 here; keep the empty-buffer release explicit
    // anyway rather than relying on subarray(-1)'s keep-last-byte semantics.
    const first = this.buffer.findIndex((byte) => byte > 0x20);
    this.buffer = this.release(first < 0 ? Buffer.alloc(0) : this.buffer.subarray(first));
    const headerEnd = this.buffer.indexOf("\r\n\r\n");
    if (headerEnd < 0) {
      if (this.buffer.length <= MCP_STDIO_MAX_FRAME_BYTES) return this.wait();
      return this.discardBuffer("header");
    }
    if (headerEnd > MCP_STDIO_MAX_FRAME_BYTES) return this.discardBuffer("header");

    const headers = this.buffer.subarray(0, headerEnd).toString("utf-8").split("\r\n");
    const lengthHeader = headers.find((line) => line.toLowerCase().startsWith(HEADER_PREFIX));
    // Content-Length is a decimal whole token: parseInt would read "12abc" as
    // 12 and "0x10" as 0, and the mis-framed body then desyncs every later
    // frame in the stream. A malformed or missing length drops the buffer,
    // exactly like the negative and NaN cases below.
    const lengthText = lengthHeader ? lengthHeader.split(":").slice(1).join(":").trim() : "";
    const contentLength = /^\d+$/.test(lengthText) ? Number.parseInt(lengthText, 10) : Number.NaN;
    if (!Number.isFinite(contentLength) || contentLength < 0) {
      this.buffer = Buffer.alloc(0);
      return null;
    }

    const bodyStart = headerEnd + 4;
    if (contentLength > MCP_STDIO_MAX_FRAME_BYTES) {
      const rest = this.buffer.subarray(bodyStart);
      this.skipBytes = Math.max(0, contentLength - rest.length);
      this.buffer = this.release(rest.subarray(Math.min(contentLength, rest.length)));
      return { kind: "too-large", form: "header" };
    }
    const bodyEnd = bodyStart + contentLength;
    if (this.buffer.length < bodyEnd) return this.wait();
    const text = this.buffer.subarray(bodyStart, bodyEnd).toString("utf-8");
    this.buffer = this.release(this.buffer.subarray(bodyEnd));
    return { kind: "body", text, form: "header" };
  }

  /** A line frame, `"blank"` for an empty line, or `null` when more bytes must arrive. */
  private nextLine(): McpFrame | "blank" | null {
    const newline = this.buffer.indexOf("\n");
    if (newline < 0) {
      if (this.buffer.length <= MCP_STDIO_MAX_FRAME_BYTES) return this.wait();
      this.skipLine = true;
      return this.discardBuffer("line");
    }
    if (newline > MCP_STDIO_MAX_FRAME_BYTES) {
      this.buffer = this.release(this.buffer.subarray(newline + 1));
      return { kind: "too-large", form: "line" };
    }
    const text = this.buffer.subarray(0, newline).toString("utf-8").replace(/\r$/, "");
    this.buffer = this.release(this.buffer.subarray(newline + 1));
    if (text.trim().length === 0) return "blank";
    return { kind: "body", text, form: "line" };
  }

  /** An empty view would keep the old allocation alive while the connection idles. */
  private release(view: Buffer<ArrayBuffer>): Buffer<ArrayBuffer> {
    return view.length === 0 ? Buffer.alloc(0) : view;
  }

  private wait(): null {
    this.waitingBytes = this.buffer.length;
    return null;
  }

  private discardBuffer(form: McpFrameForm): McpFrame {
    this.buffer = Buffer.alloc(0);
    return { kind: "too-large", form };
  }
}
