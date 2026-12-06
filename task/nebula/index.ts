import * as path from 'node:path';
import { files, podman, systemd } from '@bensku/tunkki';
import {
    combine,
    type TaskOutput,
    type TaskType,
    taskType,
} from '@bensku/tunkki/task';
import { nebula } from '@bensku/tunkki/task/util';

export interface SetupState {
    localPath: string;
}

/**
 * Installs Nebula on host. Note that for container networking, you also
 * need nebula-netavark, which is installed with nebula.netavarkSetup!
 */
export const setup = combine<SetupState, TaskOutput>((state, opts) => {
    const daemonFile = files.put(
        'nebula',
        {
            localPath: path.join(state.localPath, 'nebula'),
            remotePath: '/usr/bin/nebula',
            mode: 0o755,
        },
        opts,
    );
    files.put(
        'nebula-cert',
        {
            localPath: path.join(state.localPath, 'nebula-cert'),
            remotePath: '/usr/bin/nebula-cert',
            mode: 0o755,
        },
        { ...opts, dependencies: [daemonFile.id] },
    );
});

/**
 * Installs nebula-netavark, i.e. container networking support for Nebula.
 * Base Nebula installation is required; nebula.setup can do that for you.
 */
export const netavarkSetup = combine<SetupState, TaskOutput>((state, opts) => {
    // Copy binaries to target
    const daemonFile = files.put(
        'nebula-netavarkd',
        {
            localPath: path.join(state.localPath, 'nebula-netavarkd'),
            remotePath: '/usr/bin/nebula-netavarkd',
            mode: 0o755,
        },
        opts,
    );
    const pluginFile = files.put(
        'plugin',
        {
            localPath: path.join(state.localPath, 'nebula-netavark-plugin'),
            remotePath: '/usr/lib/netavark/nebula',
            mode: 0o755,
        },
        opts,
    );

    // Enable nebula-netavarkd service
    const svc = systemd.service(
        'service',
        {
            name: 'nebula-netavarkd',
            type: 'notify',
            exec: ['/usr/bin/nebula-netavarkd'],
            execReload: '/bin/kill -HUP $MAINPID',
            restart: 'on-failure',
            install: {
                wantedBy: 'multi-user.target',
            },
        },
        {
            ...opts,
            dependencies: [daemonFile.id, pluginFile.id],
            requireReapply: true,
        },
    );

    // Create podman network unless it already existed
    podman.network(
        'nebulanet',
        {
            name: 'nebula',
            driver: 'nebula',
            networkDeleteOnStop: true,
        },
        { ...opts, dependencies: [svc.id] },
    );
});

export type CA = nebula.CA;
export type Network = nebula.Network;

export const network = taskType<nebula.Network, TaskOutput>(
    'nebula.network',
    import.meta.resolve('./network'),
);

export type Endpoint = nebula.Endpoint;
export type EndpointState = nebula.EndpointState;

const endpointImpl = taskType<nebula.EndpointState, TaskOutput>(
    'nebula.endpoint',
    import.meta.resolve('./endpoint'),
);

/**
 * Creates a Nebula endpoint, but does not by itself connect it to anything.
 * The endpoint stores only the parts of its network that affect it, so it is
 * redeployed when e.g. a VIP starts or stops targeting it, even when the
 * network is applied by another stack.
 */
export const endpoint: TaskType<nebula.Endpoint, TaskOutput> = (
    id,
    input,
    opts,
) => endpointImpl(id, nebula.endpointState(input), opts);
