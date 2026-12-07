import type { NetworkInterfaceInfo } from 'node:os'

import { describe, expect, it } from 'vitest'

import { lanAddressOf } from './lan.ts'

const ipv4 = (address: string, internal = false): NetworkInterfaceInfo => ({
  address,
  netmask: '255.255.255.0',
  family: 'IPv4',
  mac: '00:00:00:00:00:00',
  internal,
  cidr: `${address}/24`,
})

const ipv6 = (address: string): NetworkInterfaceInfo => ({
  address,
  netmask: 'ffff:ffff:ffff:ffff::',
  family: 'IPv6',
  mac: '00:00:00:00:00:00',
  internal: false,
  cidr: `${address}/64`,
  scopeid: 0,
})

describe('lanAddressOf', () => {
  it('picks the IPv4 address another device on the network can reach', () => {
    expect(
      lanAddressOf({
        lo0: [ipv4('127.0.0.1', true)],
        en1: [ipv4('169.254.10.20')],
        en0: [ipv6('fe80::1'), ipv4('192.168.1.23')],
        bridge100: [ipv4('192.168.64.1')],
      })
    ).toBe('192.168.1.23')
  })

  it('finds none on a machine that is on no network', () => {
    expect(
      lanAddressOf({
        lo0: [ipv4('127.0.0.1', true)],
        en0: [ipv4('169.254.10.20')],
      })
    ).toBeUndefined()
  })
})
