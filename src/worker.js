import { parentPort, workerData } from 'node:worker_threads'
import { connect, isBusy } from './db.js'
import { dispatchOne } from './dispatch.js'

const db = connect(workerData)
function run() {
  try {
    for (let i = 0; i < 16; i++) {
      if (!dispatchOne(db)) return setTimeout(run, 75)
    }
  } catch (error) {
    if (!isBusy(error)) throw error
    // The transaction never committed. The same job is still durable.
    return setTimeout(run, 100)
  }
  setImmediate(run)
}
parentPort.once('message', () => {
  db.close()
  process.exit(0)
})
parentPort.postMessage('ready')
run()
