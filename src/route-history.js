const SAMPLE_LIMIT = 32;
const SAMPLE_TTL = 5 * 60 * 1000;
const MIN_SAMPLES = 4;
const EWMA_WEIGHT = 0.2;

export class RouteHistory {
  samples = null;
  total = 0;
  updatedAt = -Infinity;
  successEWMA = null;
  delayEWMA = null;

  record(outcome, elapsed, now) {
    if (now - this.updatedAt > SAMPLE_TTL) {
      this.total = 0;
      this.successEWMA = this.delayEWMA = null;
    }
    this.updatedAt = now;
    const success = outcome === 'success';
    const samples = this.samples ??= new Float64Array(SAMPLE_LIMIT);
    samples[this.total++ % SAMPLE_LIMIT] = success ? elapsed : outcome === 'timeout' ? -2 : -1;
    this.successEWMA = this.average(this.successEWMA, Number(success));
    if (success) this.delayEWMA = this.average(this.delayEWMA, elapsed);
  }

  average(previous, next) {
    return previous === null ? next : previous + EWMA_WEIGHT * (next - previous);
  }

  count(now) {
    return now - this.updatedAt > SAMPLE_TTL ? 0 : Math.min(this.total, SAMPLE_LIMIT);
  }

  confident(now) {
    return this.count(now) >= MIN_SAMPLES;
  }

  summary(now) {
    const count = this.count(now);
    if (!count) return null;
    const samples = this.samples.subarray(0, count);
    const successful = [...samples].filter(value => value >= 0).sort((a, b) => a - b);
    const percentile = p => successful[Math.ceil(p * successful.length) - 1] ?? null;
    return {
      count, successful: successful.length, timeouts: samples.filter(value => value === -2).length,
      p50: percentile(0.5), p95: percentile(0.95), success: this.successEWMA, delay: this.delayEWMA,
    };
  }
}

export class RoutePreference {
  choice = 0;
  comparisons = 0;
  lanes = 0;

  choose(first, second, now) {
    if (!first.response.confident(now) || !second.response.confident(now)) {
      this.choice = this.comparisons = this.lanes = 0;
      return 0;
    }
    const score = route => (route.dial.count(now) ? route.dial.delayEWMA ?? 0 : 0) +
      (route.response.delayEWMA ?? 0) + (1 - route.response.successEWMA) * 2000 +
      (route.dial.count(now) ? (1 - route.dial.successEWMA) * 1000 : 0);
    const scores = [score(first), score(second)];
    const ahead = scores[this.choice] - scores[1 - this.choice];
    if (ahead > Math.max(60, scores[this.choice] * 0.2)) {
      if (++this.comparisons === 2) {
        this.choice = 1 - this.choice;
        this.comparisons = 0;
      }
    } else {
      this.comparisons = 0;
    }
    // Sample the other route only on an actual client lane, so recovery can
    // be observed even when the two methods have different response times.
    return ++this.lanes % 8 === 0 ? 1 - this.choice : this.choice;
  }
}
