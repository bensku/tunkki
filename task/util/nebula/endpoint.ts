import * as path from 'node:path';
import ipaddr from 'ipaddr.js';
import {
    type Firewall,
    type FirewallRule,
    formatFirewallRule,
    type NebulaFirewall,
} from './firewall';
import type { CA, Network } from './network';

export interface Endpoint {
    /**
     * Network this endpoint belongs to. Only the parts that affect this
     * endpoint are stored, so e.g. changing the network's DNS servers does
     * not redeploy it.
     */
    network: Network;

    /**
     * Endpoint id. This is NOT same as hostname, and only needs to be unique
     * within machine. Containers join networks by their ids.
     */
    id: string;

    /**
     * Hostname for endpoint. Usually, this must be unique within network.
     */
    hostname: string;

    /**
     * Overlay IP address for the endpoint. If absent, we'll auto-assign one
     * from host's pool. Endpoints without a fixed IP can't be lighthouses,
     * route gateways or VIP targets.
     */
    ip?: string;

    /**
     * Underlay networking configuration. Optional. If absent, Nebula will
     * listen on all interfaces on kernel-selected port.
     */
    underlay?: {
        host?: string;
        port?: number;
    };

    /**
     * Firewall groups of this endpoint. Firewall rules in other endpoints may
     * refer to these to allow traffic.
     */
    groups: string[];

    /**
     * Nebula firewall configuration.
     */
    firewall: Firewall;

    logLevel?: string;

    /**
     * Names of non-default routes to enable for this endpoint.
     */
    enableRoutes?: string[];
}

/**
 * What the endpoint task stores: the endpoint, plus everything about its
 * network that its certificate and config depend on. Network changes that
 * don't affect the endpoint don't change this, so they don't redeploy it.
 * The network's prefix and dynamic prefix can't change, so the handler reads
 * them from the network config on the host instead.
 */
export interface EndpointState extends Omit<Endpoint, 'network'> {
    /**
     * Network id.
     */
    network: string;

    /**
     * CA that signs the endpoint's certificate.
     */
    signingCA: CA;

    /**
     * Whether this endpoint is one of the network's lighthouses.
     */
    lighthouse: boolean;

    /**
     * Routes and VIPs this endpoint is a gateway for, in CIDR notation. These
     * go to its certificate's unsafe networks. Sorted, so that reordering
     * gateways or VIP targets doesn't change them.
     */
    unsafeNetworks: string[];

    /**
     * VIPs that target this endpoint. Sorted.
     */
    unsafeAddresses: string[];
}

/**
 * Picks the parts of the endpoint's network that affect it.
 */
export function endpointState(endpoint: Endpoint): EndpointState {
    const { network, ...rest } = endpoint;
    const ip = endpoint.ip;
    const unsafeNetworks = new Set<string>();
    const unsafeAddresses = new Set<string>();
    if (ip) {
        for (const route of Object.values(network.routes)) {
            if (route.via.some((via) => via.gateway === ip)) {
                unsafeNetworks.add(route.route);
            }
        }
        for (const vip of Object.values(network.virtualIps)) {
            if (vip.targets.includes(ip)) {
                unsafeNetworks.add(`${vip.vip}/128`); // Same as the route networkToConfig makes
                unsafeAddresses.add(vip.vip);
            }
        }
    }
    return {
        ...rest,
        network: network.id,
        signingCA: network.signingCA,
        lighthouse: network.lighthouses.some((lh) => lh.vpnIp === ip),
        unsafeNetworks: [...unsafeNetworks].sort(),
        unsafeAddresses: [...unsafeAddresses].sort(),
    };
}

export async function endpointToConfig(endpoint: EndpointState) {
    // Convert simple firewalls to format closer to what Nebula understands
    let firewall: NebulaFirewall;
    if (Array.isArray(endpoint.firewall)) {
        firewall = {
            outbound: [],
            inbound: [],
        };
        for (const [dir, port, group] of endpoint.firewall) {
            let rule: FirewallRule;
            if (group === 'any') {
                rule = {
                    port,
                    host: 'any',
                };
            } else {
                rule = {
                    port,
                    group,
                };
            }
            if (dir === 'in') {
                firewall.inbound.push(rule);
            } else {
                firewall.outbound.push(rule);
            }
        }
    } else {
        firewall = endpoint.firewall;
    }

    return {
        // Import network's shared config!
        import: `network/${endpoint.network}.yml`,
        pki: {
            // Actual host/endpoint key material is secret!
            cert: `/etc/nebula/endpoints/${endpoint.id}/host.crt`,
            key: `/etc/nebula/endpoints/${endpoint.id}/host.key`,
            _updated_at: Date.now(), // Make sure nebula-netavark reloads, because it won't wartch host.crt or key!
        },
        lighthouse: endpoint.lighthouse
            ? {
                  hosts: [], // Override lighthouse hosts, active lighthouse must not have any
                  am_lighthouse: true,
                  serve_dns: true,
                  dns: {
                      host: endpoint.ip,
                      port: 53,
                  },
              }
            : undefined,
        // TODO remote_allow_list, remote_allow_ranges
        local_allow_list: {
            // TODO configurable
            interfaces: {
                // Don't advertise Nebula or container IPs to lighthouses
                'tun.*': false,
                'veth.*': false,
                'podman.*': false,
            },
        },
        listen: {
            host: endpoint.underlay?.host,
            port: endpoint.underlay?.port ?? 0,
            // TODO rest of configs
        },
        // TODO routines
        punchy: {
            // TODO configurable, if you were to somehow need this with IPv6
            punch: false,
        },
        // TODO preferred_ranges, sshd, relay, tun
        logging: {
            level: endpoint.logLevel ?? 'info',
            format: 'json',
        },
        enable_routes: endpoint.enableRoutes,
        // TODO stats, handshakes
        tunnels: {
            drop_inactive: true, // TODO configurable
            inactivity_timeout: '3m',
        },
        firewall: {
            // TODO inbound_action, outbound_action, conntract, etc.
            // TODO unsafe hosts directly allowing hosts, allowing entire CAs, etc.
            outbound: firewall.outbound.map(formatFirewallRule),
            inbound: firewall.inbound.map(formatFirewallRule),
        },
        // VIPs that target this endpoint (nebula-netavark specialty)
        unsafe_addresses: endpoint.ip ? endpoint.unsafeAddresses : undefined,
    };
}

export function getRandomIp(cidr: string): string {
    const [prefix, prefixLen] = ipaddr.parseCIDR(cidr);
    const prefixBytes = prefix.toByteArray();
    const totalBytes = prefixBytes.length; // 4 for IPv4, 16 for IPv6
    const random = crypto.getRandomValues(new Uint8Array(totalBytes));

    const out = new Uint8Array(totalBytes);
    for (let i = 0; i < totalBytes; i++) {
        const bitStart = i * 8;
        const pByte = prefixBytes[i]!;
        const rByte = random[i]!;
        if (bitStart + 8 <= prefixLen) {
            out[i] = pByte;
        } else if (bitStart >= prefixLen) {
            out[i] = rByte;
        } else {
            const keep = prefixLen - bitStart;
            const mask = (0xff << (8 - keep)) & 0xff;
            out[i] = (pByte & mask) | (rByte & ~mask);
        }
    }
    return ipaddr.fromByteArray(Array.from(out)).toString();
}

export function getPrefixLen(cidr: string): number {
    const [, prefixLen] = ipaddr.IPv6.parseCIDR(cidr);
    return prefixLen;
}
