// A third host credit permits overlap with the socket. Spend it later when
// the second PBO routinely sits behind the first. All times use the same
// page clock. The fence poll wakes us, so there is no extra per-frame timer.
export class AdaptiveCredits {
  private previous = 0;
  private delay = 0;
  private until = 0;

  complete(start: number, end: number, pending: number) {
    const period = end - this.previous;
    const overlap = this.previous - start;
    // Keep most of a frame for the next draw. Shorten the hold if draws
    // stop overlapping, and release immediately when the queue drains.
    const target = Math.max(0, Math.min(period / 3, overlap * 0.7));
    this.delay += (target - this.delay) * 0.2;
    this.previous = end;
    this.until = pending && this.delay >= 1 ? end + this.delay : 0;
  }

  get holding() { return this.until !== 0; }

  release(now: number) {
    if (!this.until || now < this.until) return false;
    this.until = 0;
    return true;
  }
}
