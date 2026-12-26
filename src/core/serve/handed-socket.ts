import { type AddressInfo, Socket } from "node:net";

// On macOS launchd opens the login service's port and hands the listening socket to each process
// it starts, as standard input (unit.ts). The port then stays taken between two processes, so no
// other program can get it, and with it the token every open page sends.

/**
 * Whether `fd` is a socket at 127.0.0.1 and `port`, looked at without listening on it. It must be:
 * when another program has the port as the service loads, launchd says nothing and hands over a
 * socket with no address, and listening on that one opens a random port on every interface.
 */
export function isOwnSocket(fd: number, port: number): boolean {
  try {
    // Neither read nor written: a socket Node watches already can't then be listened on.
    const { address, port: at } = new Socket({ fd, readable: false, writable: false }).address() as Partial<AddressInfo>;
    return address === "127.0.0.1" && at === port;
  } catch {
    return false; // not a socket at all
  }
}
