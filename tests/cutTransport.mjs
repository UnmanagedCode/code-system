// A TRANSPORT WHOSE STDIN PAYLOAD ENDS EARLY — a connection that drops
// mid-transfer, as the far side sees it: a clean end of input after `n` bytes.
// Cut by byte count, never by timing.
//
// `cutTransport` wraps a piped request only; everything else is the real
// transport's.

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

// The other direction: the far side's answer arrives `n` bytes long and the
// exit status says 0, as it does for a connection or a server that loses the
// tail and reports nothing.
const CUT_OUTPUT = 'n=$1; shift; "$@" | head -c "$n"';

export function cutOutputTransport(real, n) {
  return {
    ...real,
    spawnPlan(config, req) {
      const plan = real.spawnPlan(config, req);
      return { ...plan, file: '/bin/sh', args: ['-c', CUT_OUTPUT, 'sh', String(n), plan.file, ...plan.args] };
    },
  };
}
