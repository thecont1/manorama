// USD at marginal rates, not an allocated invoice. Keep the two price
// references beside the editable assumptions in the opman panel.
export const defaultWorkload = { cpu: 5, reads: 10, writes: 0.05 }
export type Workload = typeof defaultWorkload

export function serviceCost(requests: number, bytes: number, days: number, model: Workload) {
  const cpuMs = requests * model.cpu
  const rowsRead = requests * model.reads
  const rowsWritten = requests * model.writes
  const workers = (requests * 0.30 + cpuMs * 0.02) / 1e6
  const database = rowsRead / 1e9 + rowsWritten / 1e6
  const storage = bytes / 1e9 * 0.75 * days / 30
  return { cpuMs, rowsRead, rowsWritten, workers, database, storage, total: workers + database + storage }
}

// Apply the included pools once for the whole hypothetical deployment.
export function monthlyScenario(owners: number, requestsEach: number, mbEach: number, model: Workload) {
  const requests = owners * requestsEach
  const cost = serviceCost(requests, owners * mbEach * 1e6, 30, model)
  const pooled = 5 + Math.max(0, requests - 10e6) * 0.30 / 1e6
    + Math.max(0, cost.cpuMs - 30e6) * 0.02 / 1e6
    + Math.max(0, cost.rowsRead - 25e9) / 1e9
    + Math.max(0, cost.rowsWritten - 50e6) / 1e6
    + Math.max(0, owners * mbEach / 1000 - 5) * 0.75
  return { pooled, annualPerOwner: owners ? pooled * 12 / owners : null }
}
