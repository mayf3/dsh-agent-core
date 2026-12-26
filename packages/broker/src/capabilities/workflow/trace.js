import { selector } from '../../../../execution-history/src/workflow-trace-access/authority.js'
import { check, uuid, TraceError } from '../../../../execution-history/src/workflow-trace-source/wire.js'

const denied = 'NOT_FOUND_OR_DENIED'

/** Explicit installation only. No generic model-facing or code-mode
 * capability is registered. One machine-bound viewer and one destination.
 * All operations, including inspection, run under the reader's final gate. */
export function bindWorkflowTrace({ reader, verifyCaller }) {
  check(typeof verifyCaller === 'function')
  function authorize() {
    check(verifyCaller() === true,denied)
  }
  async function read(input) {
    try {
      authorize()
      const selected = selector(input)
      check(selected.view === 'FULL',denied)
      return await reader.read(selected)
    } catch { throw new TraceError(denied) }
  }
  function lookup(operation) {
    return async handle => {
      try {
        authorize()
        return await reader[operation](uuid(handle))
      } catch (error) {
        throw new TraceError(error.code === 'INTERRUPTED' ? 'INTERRUPTED' : denied)
      }
    }
  }
  const inspect = lookup('inspect')
  const consume = lookup('consume')
  const fetch = async input => consume(await read(input))
  return Object.freeze({ read,inspect,consume,fetch })
}
