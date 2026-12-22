// A TRANSPORT WHOSE STDIN PAYLOAD ENDS EARLY — a connection that drops
// mid-transfer, as the far side sees it: a clean end of input after `n` bytes.
// Cut by byte count, never by timing.
//
// Only a piped request is wrapped; everything else is the real transport's.

const CUT = 'n=$1; shift; head -c "$n" | "$@"';

export function cutPlan(plan, n) {
  return { ...plan, file: '/bin/sh', args: ['-c', CUT, 'sh', String(n), plan.file, ...plan.args] };
}

export function cutTransport(real, n) {
  return {
    ...real,
    spawnPlan(config, req) {
      const plan = real.spawnPlan(config, req);
      return req.stdinMode === 'pipe' ? cutPlan(plan, n) : plan;
    },
  };
}
