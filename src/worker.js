import { parentPort, workerData } from 'node:worker_threads'
import { connect } from './db.js'
import { dispatchOne } from './dispatch.js'

const db = connect(workerData)
function run() {
  for (let i = 0; i < 16; i++) {
    if (!dispatchOne(db)) {
      setTimeout(run, 75)
      return
    }
  }
  setImmediate(run)
}
parentPort.once('message', () => {
  db.close()
  process.exit(0)
})
parentPort.postMessage('ready')
run()
