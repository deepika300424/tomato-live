// Worker fixture for tests that must contend on different SQLite connections.
import { parentPort, workerData } from 'node:worker_threads'
import { connect } from '../src/db.js'
import { orderService } from '../src/orders.js'

const { path, rider, offer } = workerData
const db = connect(path)
const orders = orderService(db)
parentPort.once('message', () => {
  try {
    const order = orders.accept(rider, offer)
    parentPort.postMessage({ status: 200, rider: order.rider_id })
  } catch (error) {
    if (error.code !== 'OFFER_CLOSED') throw error
    parentPort.postMessage({ status: error.statusCode })
  } finally {
    db.close()
  }
})
parentPort.postMessage('ready')
