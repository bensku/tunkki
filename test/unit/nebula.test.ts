import { describe, expect, test } from 'bun:test';
import {
    type Endpoint,
    endpointState,
    type Network,
} from '../../task/util/nebula';

const A = 'fd00::a';
const B = 'fd00::b';

const network: Network = {
    id: 'net',
    prefix: 'fd00::/48',
    dynamicPrefix: 'fd00:0:0:8000::/49',
    signingCA: { key: 'ca.key', cert: 'ca.crt' },
    trustedCAs: [{ key: 'ca.key', cert: 'ca.crt' }],
    lighthouses: [{ vpnIp: B, underlayAddr: 'lh:4242' }],
    routes: {
        out: {
            route: '10.0.0.0/8',
            via: [
                { gateway: A, weight: 1 },
                { gateway: B, weight: 1 },
            ],
            default: true,
        },
        other: {
            route: '192.168.0.0/16',
            via: [{ gateway: B, weight: 1 }],
            default: false,
        },
    },
    virtualIps: {
        web: { vip: 'fd01::2', targets: [B, A], type: 'failover' },
        db: { vip: 'fd01::1', targets: [A], type: 'failover' },
        mail: { vip: 'fd01::3', targets: [B], type: 'failover' },
    },
    dnsServers: ['fd00::53'],
};

function endpoint(ip: string | undefined, net = network): Endpoint {
    return {
        network: net,
        id: 'ep',
        hostname: 'ep',
        ip,
        groups: [],
        firewall: [],
    };
}

describe('endpointState', () => {
    test('picks routes and VIPs this endpoint serves', () => {
        const state = endpointState(endpoint(A));
        expect(state).toEqual({
            network: 'net',
            id: 'ep',
            hostname: 'ep',
            ip: A,
            groups: [],
            firewall: [],
            signingCA: network.signingCA,
            lighthouse: false,
            unsafeNetworks: ['10.0.0.0/8', 'fd01::1/128', 'fd01::2/128'],
            unsafeAddresses: ['fd01::1', 'fd01::2'],
        });
    });

    test('marks lighthouses', () => {
        expect(endpointState(endpoint(B)).lighthouse).toBe(true);
    });

    test('endpoints without fixed IP serve nothing', () => {
        const state = endpointState(endpoint(undefined));
        expect(state.lighthouse).toBe(false);
        expect(state.unsafeNetworks).toEqual([]);
        expect(state.unsafeAddresses).toEqual([]);
    });

    test('ignores network changes that do not affect the endpoint', () => {
        const before = endpointState(endpoint(A));
        const after = endpointState(
            endpoint(A, {
                ...network,
                lighthouses: [],
                dnsServers: [],
                routes: {
                    ...network.routes,
                    out: {
                        ...network.routes.out!,
                        via: [{ gateway: A, weight: 5 }],
                    },
                },
                virtualIps: {
                    ...network.virtualIps,
                    web: { ...network.virtualIps.web!, targets: [A, B] },
                    mail: { ...network.virtualIps.mail!, targets: [] },
                },
            }),
        );
        expect(after).toEqual(before);
    });

    test('notices when a VIP starts targeting the endpoint', () => {
        const state = endpointState(
            endpoint(A, {
                ...network,
                virtualIps: {
                    ...network.virtualIps,
                    mail: { ...network.virtualIps.mail!, targets: [B, A] },
                },
            }),
        );
        expect(state.unsafeAddresses).toEqual([
            'fd01::1',
            'fd01::2',
            'fd01::3',
        ]);
    });
});
