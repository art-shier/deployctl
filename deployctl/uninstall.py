"""Remove the verified local deployment, retaining data volumes and job completion records."""
import json
import re

from .contract import DIGEST_IMAGE
from .deployment_state import normalize_state
from .runtime import atomic_json, project_name
from .stack_jobs import JobDockerAdapter
from .stack_manager import StackManager


def stack_resources(manager, home, folder, app, env, state):
    stack = StackManager(manager, home, folder, app, env)
    images, containers = set(), []
    for ref in (state['current'], state['previous']):
        if ref:
            config = stack.load(ref).release['deployment']
            images.update(node['image'] for kind in ('services', 'jobs') for node in config[kind].values())
    # Stop application writers before the persistent services they use.
    for name, item in sorted(state['services'].items(), key=lambda entry: entry[1]['lifecycle'] == 'persistent'):
        snapshot = stack.load(item['snapshot'])
        driver = stack.driver(snapshot, state)
        images.add(driver.config['services'][name]['image'])
        container = driver.container(name)
        if container is not None:
            if not item['container_id']:
                raise ValueError('unregistered service container; refusing removal')
            driver.verify_container(name, container, expected_id=item['container_id'])
            containers.append(container['Id'])
    for name, item in state['jobs'].items():
        driver = stack.driver(stack.load(item['snapshot']), state)
        job = JobDockerAdapter(driver, name)
        images.add(job.spec['image'])
        container = driver.inspect('container', job.name(item['container']))
        if container is not None:
            if (container['Config'].get('Labels') or {}).get('io.team-deploy.execution') != item['container']:
                raise ValueError('job execution identity changed')
            driver.verify_container(name, container, job=True)
            containers.append(container['Id'])
    return containers, images


def legacy_resources(manager, home, folder, app, env, state):
    images, containers = set(), []
    project = project_name(app, env)
    for key in ('current', 'previous'):
        ref = state[key]
        if not ref:
            continue
        directory, release, _, environment = manager.reference_environment(home, folder, ref, app)
        images.add(release['image'])
        if key != 'current':
            continue
        ids = manager.driver.compose(directory, project, environment, 'ps', '--all', '-q', 'app').splitlines()
        if not ids:
            continue
        if len(ids) != 1 or not re.fullmatch('[a-f0-9]{12,64}', ids[0]):
            raise ValueError('ambiguous deployed container')
        actual = json.loads(manager.driver._run(['docker', 'container', 'inspect', ids[0]]))[0]
        labels = actual['Config'].get('Labels') or {}
        expected = {'com.docker.compose.project': project, 'com.docker.compose.service': 'app',
                    'io.team-deploy.application': app, 'io.team-deploy.version': ref['version']}
        if environment.get('DEPLOYCTL_CONFIGURATION'):
            expected['io.team-deploy.configuration'] = environment['DEPLOYCTL_CONFIGURATION']
        if actual['Config']['Image'] != release['image'] or any(labels.get(k) != v for k, v in expected.items()):
            raise ValueError('deployed container identity changed; refusing removal')
        containers.append(actual['Id'])
    return containers, images


def uninstall_instance(manager, home, folder, app, env, state):
    marker = home / 'uninstall.json'
    if state['transaction']:
        raise ValueError('resolve pending deployment before uninstall')
    identity = {'project': app, 'environment': env, 'current': state['current']}
    if marker.exists():
        journal = json.loads(marker.read_text())
        if journal != identity and state['current']:
            raise ValueError('uninstall snapshot changed')
    if not state['current']:
        marker.unlink(missing_ok=True)
        return 'Instance is not installed'
    manager.driver.check()
    stack = state['schema_version'] == 3
    inspect = stack_resources if stack else legacy_resources
    containers, images = inspect(manager, home, folder, app, env, state)
    if any(not re.fullmatch('[a-f0-9]{64}', cid) for cid in containers) or any(not DIGEST_IMAGE.fullmatch(image) for image in images):
        raise ValueError('invalid resource identity')
    atomic_json(marker, identity)
    run = manager.driver._run
    for cid in containers:
        run(['docker', 'stop', cid])
        run(['docker', 'container', 'rm', cid])
    local = set(run(['docker', 'image', 'ls', '--digests', '--format', '{{.Repository}}@{{.Digest}}']).splitlines())
    for image in sorted(images & local):
        if not run(['docker', 'ps', '--all', '--quiet', '--filter', 'ancestor=' + image]):
            run(['docker', 'image', 'rm', image])
    if stack:
        state.update(current=None, previous=None, services={}, binding=None)
        # Retain the resource identities so reinstall can verify and reuse the
        # existing database without replaying completed bootstrap jobs.
        StackManager(manager, home, folder, app, env).save(state)
    else:
        manager.save(home, normalize_state(None, app, env), 'uninstalled')
    marker.unlink()
    return 'Instance uninstalled; retained data volumes and configuration'
