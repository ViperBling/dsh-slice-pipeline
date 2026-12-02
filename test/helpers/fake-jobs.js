/**
 * Fake DSH jobs service for background-check tests: records every `start` call, runs the job's
 * work function immediately, and lets the test wait for its outcome or cancel it.
 */

export function fakeJobs() {
  const records = []
  let next = 1
  return {
    records,
    start(spec, ...rest) {
      const id = `job-${next}`
      next += 1
      const progress = []
      const handle = {
        id,
        updateProgress(line) {
          progress.push(String(line))
        },
        append() {}
      }
      const record = { id, spec, rest, progress, handle, control: null }
      records.push(record)
      record.control = spec.run(handle)
      return id
    },
    async wait(id) {
      const record = records.find((item) => item.id === id)
      if (record === undefined) throw new Error(`unknown fake job ${id}`)
      return record.control.done
    },
    cancel(id, reason) {
      const record = records.find((item) => item.id === id)
      if (record === undefined) throw new Error(`unknown fake job ${id}`)
      record.control.cancel(reason)
    },
    get(id) {
      return records.find((item) => item.id === id)
    }
  }
}
