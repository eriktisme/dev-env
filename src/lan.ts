import type { NetworkInterfaceInfo } from 'node:os'
import { networkInterfaces } from 'node:os'

/** Where a Worker started with `--lan` listens: every IPv4 interface of the machine. */
export const EVERY_INTERFACE = '0.0.0.0'

/*
 * The address another device on the network can reach this machine at: the
 * first IPv4 address of an interface that is not loopback, and not link-local,
 * which only exists when no network handed out an address. The system lists
 * its own interfaces first, such as Wi-Fi and Ethernet, ahead of the bridges
 * and tunnels that virtual machines and VPNs add.
 */
export const lanAddressOf = (
  interfaces: NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces()
): string | undefined =>
  Object.values(interfaces)
    .flatMap((addresses) => addresses ?? [])
    .find(
      ({ family, internal, address }) =>
        family === 'IPv4' && !internal && !address.startsWith('169.254.')
    )?.address
