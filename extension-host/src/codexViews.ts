// Codex logs changes to the set of threads with an active view in this extension host.
// A hidden webview can stay subscribed. This can corroborate a recent prompt, never prove a read.
import fs from 'node:fs';
import path from 'node:path';

const activity = /^\d{4}-\d\d-\d\d [\d:.]+ \[info\] \[extension-app-server-manager\] thread_stream_view_activity_changed active=(true|false) conversationId=([\da-f-]{36})(?:\s|$)/;

export class CodexViews {
  private readonly file: string;
  private offset = 0;
  private inode?: number;
  private active = new Set<string>();

  constructor(logDir: string) {
    this.file = path.join(logDir, '..', 'openai.chatgpt', 'Codex.log');
    this.scan(true); // skip everything from before activation
  }

  only(): string | undefined {
    if (this.scan(false) && this.active.size === 1) return this.active.values().next().value;
  }

  private scan(start: boolean): boolean {
    try {
      const stat = fs.lstatSync(this.file, { throwIfNoEntry: false });
      if (!stat?.isFile()) {
        this.active.clear();
        this.offset = 0;
        this.inode = undefined;
        return false;
      }
      if (start || (this.inode !== undefined && this.inode !== stat.ino) || stat.size < this.offset || stat.size - this.offset > 256 * 1024) {
        this.active.clear();
        this.offset = stat.size;
      }
      this.inode = stat.ino;
      const fresh = Date.now() - stat.mtimeMs < 60_000;
      if (stat.size === this.offset) return fresh;

      const buf = Buffer.alloc(stat.size - this.offset);
      const fd = fs.openSync(this.file, 'r');
      let end: number;
      try {
        const read = fs.readSync(fd, buf, 0, buf.length, this.offset);
        end = buf.lastIndexOf(10, read - 1) + 1;
      } finally {
        fs.closeSync(fd);
      }
      this.offset += end; // read a partial line again next time, keep no log text
      for (const line of buf.toString('utf8', 0, end).split('\n')) {
        const match = activity.exec(line);
        if (!match) continue;
        if (match[1] === 'true') this.active.add(match[2]);
        else this.active.delete(match[2]);
      }
      return fresh && end === buf.length;
    } catch {
      this.active.clear(); // logs may be disabled, rotated, or locked
      return false;
    }
  }
}
