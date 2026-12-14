// One owned disposable replica set per invocation, separate database pairs per case.
// Docker chooses the loopback port atomically; no free-port check/rebind race.
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { fixtureServer } from './coupled-server.mts';

const ownerLabel = 'io.coldharvest.client-test-run';
const image = 'mongo:8.0.16';
export interface SharedMongo {
  token: string;
  container: string;
  volume: string;
  port: number;
  directory: string;
}

export async function createSharedMongo(directory: string, signal: AbortSignal) {
  const server = await fixtureServer();
  await server.checkDocker(signal);
  const token = randomBytes(12).toString('hex');
  const mongo: SharedMongo = {
    token,
    container: `ch-client-test-${token}`,
    volume: `ch-client-test-${token}-data`,
    port: 0,
    directory,
  };
  await fs.writeFile(path.join(directory, 'mongo.json'), JSON.stringify(mongo), { mode: 0o600, flag: 'wx' });
  const docker = async (args: string[]) => {
    signal.throwIfAborted();
    // Settle mutating Docker commands before cleanup. Killing only their CLI can leave
    // the daemon creating a resource after we have already inspected it for removal.
    const result = await server.runCommand('docker', args, { timeoutMs: 180000 });
    signal.throwIfAborted();
    return result;
  };
  try {
    await docker(['volume', 'create', '--label', `${ownerLabel}=${token}`, mongo.volume]);
    await docker([
      'run',
      '--detach',
      '--pull=missing',
      '--name',
      mongo.container,
      '--label',
      `${ownerLabel}=${token}`,
      '--publish',
      '127.0.0.1::27017',
      '--mount',
      `type=volume,source=${mongo.volume},target=/data/db`,
      '--tmpfs',
      '/data/configdb',
      image,
      'mongod',
      '--replSet',
      'coldharvest-rs',
      '--bind_ip_all',
      '--port',
      '27017',
    ]);
    const [container] = JSON.parse(await docker(['inspect', mongo.container]));
    const bindings = container.NetworkSettings.Ports['27017/tcp'];
    if (bindings?.length !== 1 || bindings[0].HostIp !== '127.0.0.1') throw new Error('Unexpected Mongo port binding.');
    mongo.port = Number(bindings[0].HostPort);
    const config = server.readConfig({
      NODE_ENV: 'test',
      CH_TEST_INSTANCE: token.slice(0, 12),
      CH_PORT: '1',
      CH_MONGO_PORT: String(mongo.port),
    });
    await server.initializeReplicaSet(config, signal);
    await fs.writeFile(path.join(directory, 'mongo.json'), JSON.stringify(mongo), { mode: 0o600 });
    return mongo;
  } catch (error) {
    await removeSharedMongo(mongo);
    throw error;
  }
}

async function ownedResources(mongo: SharedMongo) {
  if (
    !/^[a-f0-9]{24}$/.test(mongo.token) ||
    mongo.container !== `ch-client-test-${mongo.token}` ||
    mongo.volume !== `${mongo.container}-data`
  )
    throw new Error('Refusing cleanup outside an owned client test fixture.');
  const { runCommand } = await fixtureServer();
  const docker = (args: string[]) => runCommand('docker', args);
  const ids = (await docker(['ps', '-aq', '--filter', `name=^/${mongo.container}$`])).trim();
  let container;
  if (ids) {
    [container] = JSON.parse(await docker(['inspect', ids]));
    if (
      container.Config.Labels[ownerLabel] !== mongo.token ||
      container.Config.Image !== image ||
      !container.Mounts.some((mount: any) => mount.Destination === '/data/db' && mount.Name === mongo.volume)
    )
      throw new Error('Refusing foreign test container.');
  }
  const volumes = (
    await docker(['volume', 'ls', '--format', '{{.Name}}', '--filter', `name=^${mongo.volume}$`])
  ).trim();
  if (volumes) {
    const [volume] = JSON.parse(await docker(['volume', 'inspect', mongo.volume]));
    if (volume.Labels?.[ownerLabel] !== mongo.token) throw new Error('Refusing foreign test volume.');
  }
  return { docker, container, volume: !!volumes };
}

export async function removeSharedMongo(mongo: SharedMongo) {
  const { docker, container, volume } = await ownedResources(mongo);
  if (container) await docker(['rm', '--force', container.Id]);
  if (volume) await docker(['volume', 'rm', mongo.volume]);
  const remaining = await ownedResources(mongo);
  if (remaining.container || remaining.volume) throw new Error('Owned Mongo resources remain after cleanup.');
}

let shared: Promise<SharedMongo> | undefined;
export function sharedMongo() {
  return (shared ??= (async () => {
    const directory = process.env.COLDHARVEST_TEST_RUN;
    if (!directory) throw new Error('Run coupled tests with pnpm test:coupled so the parent owns fixture cleanup.');
    const mongo: SharedMongo = JSON.parse(await fs.readFile(path.join(directory, 'mongo.json'), 'utf8'));
    if (mongo.directory !== directory || !Number.isInteger(mongo.port) || mongo.port < 1 || mongo.port > 65535)
      throw new Error('Invalid shared test fixture.');
    const { container } = await ownedResources(mongo);
    const ports = container?.NetworkSettings.Ports['27017/tcp'];
    if (
      !container?.State.Running ||
      ports?.length !== 1 ||
      ports[0].HostIp !== '127.0.0.1' ||
      ports[0].HostPort !== String(mongo.port)
    )
      throw new Error('Shared test fixture no longer owns its loopback listener.');
    return mongo;
  })());
}
