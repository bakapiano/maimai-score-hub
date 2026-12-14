/**
 * Streaming `psql COPY ... FROM STDIN` child-process pipe with strict write
 * delivery verification, backpressure handling, and clean abort support (A-R2-17).
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';

export type CopyChildFactory = (
  psqlBin: string,
  args: string[],
) => ChildProcessWithoutNullStreams;

const defaultSpawn: CopyChildFactory = (bin, args) =>
  spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'] });

export class PsqlCopyPipe {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private stderr = '';
  private exitPromise: Promise<void> | null = null;
  private exitError: Error | null = null;
  private stdinError: Error | null = null;
  private exited = false;
  private ending = false;
  private buf = '';
  private pendingBufRows = 0;
  /** Rows attempted via `writeLine()`. */
  rows = 0;
  /** Rows whose chunk write callback succeeded on `psql` stdin. */
  acknowledgedRows = 0;

  constructor(
    private readonly psqlBin: string,
    private readonly pgUrl: string,
    readonly table: string,
    private readonly columns: readonly string[],
    private readonly spawnChild: CopyChildFactory = defaultSpawn,
  ) {}

  private firstError(): Error | null {
    return this.exitError ?? this.stdinError;
  }

  private ensureStarted(): void {
    if (this.proc) {
      return;
    }
    const cols = this.columns.map((c) => `"${c}"`).join(',');
    const sql = `COPY "${this.table}" (${cols}) FROM STDIN`;
    this.proc = this.spawnChild(this.psqlBin, [
      this.pgUrl,
      '-v',
      'ON_ERROR_STOP=1',
      '-q',
      '-c',
      sql,
    ]);
    this.proc.stdin.on('error', (err: NodeJS.ErrnoException) => {
      // Never ignore EPIPE / ERR_STREAM_DESTROYED: every stdin write failure is fatal (A-R2-17).
      this.stdinError =
        this.stdinError ??
        new Error(`psql COPY ${this.table} stdin error: ${err.message}`, {
          cause: err,
        });
    });
    this.proc.stdin.on('close', () => {
      if (!this.ending) {
        this.stdinError =
          this.stdinError ??
          new Error(`psql COPY ${this.table} stdin closed prematurely`);
      }
    });
    this.proc.stderr.on('data', (d: Buffer) => {
      this.stderr += d.toString('utf8');
    });
    this.exitPromise = new Promise<void>((resolveExit, rejectExit) => {
      this.proc!.on('error', (err) => {
        this.exited = true;
        this.exitError = err;
        rejectExit(err);
      });
      this.proc!.on('close', (code) => {
        this.exited = true;
        if (code === 0) {
          resolveExit();
        } else {
          const err = new Error(
            `psql COPY ${this.table} failed (exit ${code}): ${this.stderr.trim()}`,
          );
          this.exitError = err;
          rejectExit(err);
        }
      });
    });
    this.exitPromise.catch(() => undefined);
  }

  async writeLine(fields: string[]): Promise<void> {
    const prior = this.firstError();
    if (prior) {
      throw prior;
    }
    this.ensureStarted();
    this.buf += `${fields.join('\t')}\n`;
    this.rows += 1;
    this.pendingBufRows += 1;
    if (this.buf.length >= 262_144) {
      await this.flush();
    }
  }

  async flush(): Promise<void> {
    if (!this.proc || this.buf.length === 0) {
      return;
    }
    const prior = this.firstError();
    if (prior) {
      throw prior;
    }
    if (this.exited || this.proc.stdin.destroyed || !this.proc.stdin.writable) {
      await this.exitPromise;
      throw (
        this.firstError() ??
        new Error(`psql COPY ${this.table} stdin not writable during flush`)
      );
    }
    const chunk = this.buf;
    const chunkRows = this.pendingBufRows;
    this.buf = '';
    this.pendingBufRows = 0;

    const stdin = this.proc.stdin;
    // Register drain/error/close listeners BEFORE issuing stdin.write() so a
    // 'drain' event emitted prior to the write callback is never missed (A-R3-05).
    await new Promise<void>((resolveFlush, rejectFlush) => {
      let settled = false;
      let writeDone = false;
      let drained = false;
      let needsDrain = false;
      const cleanup = () => {
        stdin.off('drain', onDrain);
        stdin.off('error', onErr);
        stdin.off('close', onClose);
      };
      const finish = (err?: Error) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        if (err) {
          rejectFlush(err);
        } else {
          resolveFlush();
        }
      };
      const maybeResolve = () => {
        if (writeDone && (!needsDrain || drained)) {
          finish();
        }
      };
      const onDrain = () => {
        drained = true;
        maybeResolve();
      };
      const onErr = (err: Error) => {
        this.stdinError = this.stdinError ?? err;
        finish(this.firstError()!);
      };
      const onClose = () => {
        if (!this.ending) {
          finish(
            this.firstError() ??
              new Error(`psql COPY ${this.table} stdin closed during write`),
          );
        }
      };
      stdin.once('drain', onDrain);
      stdin.once('error', onErr);
      stdin.once('close', onClose);
      needsDrain = !stdin.write(chunk, (err?: Error | null) => {
        if (err) {
          this.stdinError = this.stdinError ?? err;
          finish(this.firstError()!);
          return;
        }
        writeDone = true;
        maybeResolve();
      });
      if (!needsDrain) {
        stdin.off('drain', onDrain);
      }
      maybeResolve();
    });

    const postErr = this.firstError();
    if (postErr) {
      throw postErr;
    }
    this.acknowledgedRows += chunkRows;
  }

  async close(): Promise<void> {
    if (!this.proc) {
      return;
    }
    const proc = this.proc;
    try {
      await this.flush();
      const prior = this.firstError();
      if (prior) {
        throw prior;
      }
      this.ending = true;
      if (!proc.stdin.destroyed && !proc.stdin.writableEnded) {
        await new Promise<void>((resolveEnd, rejectEnd) => {
          const onErr = (err: Error) => {
            this.stdinError = this.stdinError ?? err;
            rejectEnd(this.firstError()!);
          };
          proc.stdin.once('error', onErr);
          proc.stdin.end(() => {
            proc.stdin.off('error', onErr);
            resolveEnd();
          });
        });
      }
      await this.exitPromise;
      const finalErr = this.firstError();
      if (finalErr) {
        throw finalErr;
      }
      if (this.acknowledgedRows !== this.rows) {
        throw new Error(
          `psql COPY ${this.table} delivery mismatch: attempted=${this.rows} acknowledged=${this.acknowledgedRows}`,
        );
      }
    } finally {
      this.proc = null;
    }
  }

  abort(): void {
    if (!this.proc) {
      return;
    }
    this.ending = true;
    try {
      this.proc.stdin.destroy();
    } catch {
      // ignore
    }
    try {
      if (!this.exited) {
        this.proc.kill('SIGTERM');
      }
    } catch {
      // ignore
    }
    this.proc = null;
  }
}
