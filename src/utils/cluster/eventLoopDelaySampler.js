const NANOSECONDS_PER_MILLISECOND = 1e6;
const NANOSECONDS_PER_SECOND = 1e9;

/**
 * Measures the event-loop delay of the process it runs in (the cluster primary), one window at a
 * time: each sample reports the delay since the previous one, then starts a new window. A primary
 * whose loop is delayed hands every connection in the pod over late, so this is what shows it is
 * saturated.
 */
class EventLoopDelaySampler {
    /**
     * @param {Object} params
     * @param {import('perf_hooks').IntervalHistogram} params.histogram from
     *  perf_hooks.monitorEventLoopDelay(); values in nanoseconds
     * @param {number} params.resolutionMs the resolution the histogram was created with. Each value
     *  it records is the time between two of its timer ticks, so it includes the resolution; that
     *  is subtracted to leave the delay.
     */
    constructor({ histogram, resolutionMs }) {
        this.histogram = histogram;
        this.resolutionNs = resolutionMs * NANOSECONDS_PER_MILLISECOND;
    }

    /**
     * Starts measuring.
     */
    start() {
        this.histogram.enable();
    }

    /**
     * @returns {{p99Seconds: number, maxSeconds: number}} the delay since the previous sample (0
     *  when the loop did not turn in that window)
     */
    takeSample() {
        const sample =
            this.histogram.count === 0
                ? { p99Seconds: 0, maxSeconds: 0 }
                : {
                      p99Seconds: this.delaySeconds(this.histogram.percentile(99)),
                      maxSeconds: this.delaySeconds(this.histogram.max)
                  };
        this.histogram.reset();
        return sample;
    }

    /**
     * @param {number} tickIntervalNs a value recorded by the histogram
     * @returns {number} the delay beyond the resolution, in seconds
     */
    delaySeconds(tickIntervalNs) {
        return Math.max(0, tickIntervalNs - this.resolutionNs) / NANOSECONDS_PER_SECOND;
    }
}

module.exports = {
    EventLoopDelaySampler
};
