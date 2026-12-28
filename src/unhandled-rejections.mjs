// Containment for rejected promises that megajs 1.3.10 can leave behind for
// malformed folder data. The reported message is fixed: never log URLs, keys,
// tokens or raw error text.

export const CONTAINED_REJECTION_MESSAGE =
  'MegaVidPlayer: ignored an unexpected internal asynchronous error.';

/**
 * Install the unhandled-rejection container on a process-like emitter. Without
 * it, Node's default unhandled-rejection behaviour terminates the server.
 * @param {{ on: Function, off?: Function }} [target]
 * @returns {() => void} uninstall function
 */
export function installUnhandledRejectionHandler(target = process) {
  const handler = () => {
    try {
      console.error(CONTAINED_REJECTION_MESSAGE);
    } catch {
      // ignore
    }
  };
  target.on('unhandledRejection', handler);
  return () => {
    target.off?.('unhandledRejection', handler);
  };
}
