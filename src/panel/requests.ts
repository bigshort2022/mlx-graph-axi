export class ArtifactBusyError extends Error {}
export class ArtifactCancelledError extends Error {}

/** Bounded FIFO: queued HTTP requests cannot retain unlimited responses or disk work. */
export class ArtifactRequests {
  private pending = 0;
  private closed = false;
  private queue: Promise<unknown> = Promise.resolve();

  run<T>(operation: () => Promise<T>, cancelled: () => boolean = () => false): Promise<T> {
    if (this.closed || cancelled()) return Promise.reject(new ArtifactCancelledError());
    if (this.pending >= 8) return Promise.reject(new ArtifactBusyError());
    this.pending++;
    const next = this.queue.then(() => {
      if (this.closed || cancelled()) throw new ArtifactCancelledError();
      return operation();
    }).finally(() => { this.pending--; });
    this.queue = next.catch(() => undefined);
    return next;
  }

  close(): void { this.closed = true; }
}
