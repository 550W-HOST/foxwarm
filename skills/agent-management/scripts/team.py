# ToolScript. The lead runs start; the new coordinator runs delegate under its own rules.
import json


def allow(names, args=None, node=None):
    rule = {'tool': {'source': 'builtin', 'name': names}, 'action': 'allow'}
    if args:
        rule['args'] = args
    if node:
        rule['node'] = node
    return rule


def team_rules(root, workers, coordinator):
    # The coordinator's grants cap each worker too. Assignment and completion both send messages.
    rules = [
        {'node': {'exact': 'master'}, 'action': 'deny'},
        allow('send_to_session', {'sessionId': {'session': {'relation': 'parent'}}}),
        allow('task', {'action': ['get', 'complete'], 'taskId': {'task': {'owned': True}}}),
    ]
    for worker in workers:
        leaf = root + '-' + worker['name']
        work = {'tool': {'source': 'node', 'name': ['read', 'write', 'edit', 'exec']},
                'node': {'exact': leaf}, 'action': 'allow'}
        if worker.get('command'):
            work['tool']['name'] = 'exec'
            work['args'] = {'command': worker['command']}
        rules.append(work)
        if coordinator:
            rules += [
                allow('node', {'action': 'create', 'parentNode': root, 'nodeId': leaf}, root),
                allow('node', {'action': 'ensure', 'nodeId': leaf}, {'exact': leaf}),
                allow('create_agent', {'agentName': leaf.split('/')[1], 'defaultNode': leaf, 'temporary': True}),
                allow('create_child_session', {'node': leaf, 'newAgent': {'exists': True}, 'taskId': {'exists': True}}),
            ]
    if coordinator:
        rules += [
            allow('run_skill', {'skillName': 'agent-management', 'script': 'scripts/team.py'}),
            allow('task', {'action': 'create', 'ownerSessionId': {'exists': False}}),
            allow('send_to_session', {'sessionId': {'session': {'relation': 'child'}}}),
            allow('wait'),
        ]
    return rules + [{'action': 'deny'}]


def assign(provider, node, profile, agent, description, rules, parent=None):
    request = {'action': 'create', 'providerId': provider, 'nodeId': node, 'parameters': {'profile': profile}}
    if parent:
        request['parentNode'] = parent
    call_tool('node', request)
    task = call_tool('task', {'action': 'create', 'title': 'Assignment for ' + agent, 'description': description})
    result = call_tool('create_child_session', {'newAgent': {'name': agent, 'defaultNode': node,
        'rules': rules}, 'suffix': 'work', 'node': node, 'taskId': task['taskId']})
    return {'node': node, 'taskId': task['taskId'], 'session': result['sessionId']}


def check_name(name):
    if not name or len(name) > 30 or any(ch not in 'abcdefghijklmnopqrstuvwxyz0123456789-' for ch in name) or name.startswith('-'):
        raise ValueError('Choose short names using lowercase letters, digits and hyphens.')


def main(args):
    team = args['team']
    check_name(team)
    provider = args['providerId']
    root = provider + '/' + team
    profile = args['workerProfile']
    workers = args['workers']
    if not isinstance(workers, list) or not workers:
        raise ValueError('Supply a nonempty workers list.')
    names = ['lead']
    for worker in workers:
        name = worker['name']
        check_name(name)
        if name in names:
            raise ValueError('Use distinct worker names. The name lead is reserved.')
        names.append(name)
        command = worker.get('command')
        if not isinstance(worker['assignment'], str) or not worker['assignment'].strip() or (command is not None and (not isinstance(command, str) or not command.strip())):
            raise ValueError('Give each worker an assignment. Omit command for ordinary file and command access.')
    step = args.get('step', 'start')
    if step == 'start':
        child = {'step': 'delegate', 'team': team, 'providerId': provider, 'workerProfile': profile, 'workers': workers}
        description = ('Create the workers and their Nodes with one ctl call: command '
            '`skill run agent-management --script scripts/team.py --args @job` and values ' + json.dumps({'job': child}) +
            '. Wait for every worker Task completion. Complete your own Task with all results, including Node IDs and absolute file paths. '
            'The parent collects the files and destroys the tree. For a stopped worker use node ensure with the original Node ID and profile. If setup fails, report the error through your Task.')
        return assign(provider, root, args['teamProfile'], team + '-lead', description, team_rules(root, workers, True))
    if step != 'delegate':
        raise ValueError('Use start or delegate.')
    assigned = []
    for worker in workers:
        agent = team + '-' + worker['name']
        description = worker['assignment'] + '\n'
        if worker.get('command'):
            description += 'Use exec with exactly this command: ' + worker['command'] + '\n'
        description += 'Work only on your assigned Node. Complete this Task with your result and any absolute output paths, then stop.'
        assigned.append(assign(provider, provider + '/' + agent, profile, agent, description, team_rules(root, [worker], False), root))
    return {'workers': assigned, 'next': 'Wait for all worker results, then complete your own Task.'}
