export function assertTopLevel(env = process.env) {
  if (Number(env.CROSS_SWARM_DEPTH) >= 1) {
    throw new Error('Cross-Swarm recursion prevented: workers cannot run swarm control commands.');
  }
}
