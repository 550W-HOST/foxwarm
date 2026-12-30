#!/usr/bin/env python3
"""Read-only summary of a Foxwarm data directory for a checkup.

Usage: checkup.py DATA_ROOT [--agents-dir DIR] [--days N]

Prints JSON: how Foxwarm runs, disk space, each Agent's prompt memory, failing timers, failed
model requests, channel errors, and the chats that reach each Agent. It opens databases
read-only and leaves out timer messages, command lines and configuration values. Standard library only.
"""
import argparse
import collections
import json
import os
from pathlib import Path
import re
import shutil
import sqlite3
import subprocess
import sys
import time

# Newest request results examined, so a long history stays quick to read.
RECENT_RESULTS = 5000

# Channel types that take messages from people outside Foxwarm. A binding's prefix is the channel ID.
EXTERNAL_CHANNELS = {'telegram', 'matrix', 'weixin', 'wework', 'qqbot'}
INTERNAL_CHANNELS = {'webui', 'tui', 'internal'}


def read_json(path):
    try:
        return json.loads(path.read_text(encoding='utf-8'))
    except FileNotFoundError:
        return {}


def when(milliseconds):
    return time.strftime('%Y-%m-%d %H:%M', time.localtime(milliseconds / 1000))


def short(value, limit=200):
    text = ' '.join(str(value).split())
    return text if len(text) <= limit else text[:limit] + '…'


def running(state):
    """How Main was installed, from the command line of the PID in its lock file."""
    try:
        pid = int((state / 'main.lock').read_text().strip())
        command = subprocess.run(['ps', '-ww', '-o', 'args=', '-p', str(pid)], capture_output=True, text=True).stdout.strip()
    except (OSError, ValueError):
        return {'note': 'Main process not identified'}
    result = {}
    root = re.search(r'--installation-root (.+)$', command)
    if root:
        result['programDirectory'] = root[1]
        release = read_json(Path(root[1]) / 'runtime/current/release.json')
        result['installation'] = 'release package' if release else 'source' if (Path(root[1]) / '.git').exists() else 'unknown'
    else:
        release = read_json(Path('/app/release.json'))
        result['installation'] = 'Docker' if command.startswith('/app/Foxwarm') else 'unknown'
    if release:
        result['version'] = release.get('version')
    return result


def memory(root, agents, metadata):
    """Top-level memory files: each Agent's own size and the total with inherited memory."""
    own = {}
    for directory in sorted(agents.iterdir()):
        if directory.is_dir() and not directory.name.startswith(('.', '@')):
            files = sorted((directory / 'memory').glob('*.md'))
            own[directory.name] = {file.name: file.stat().st_size for file in files}
    rows = []
    for name, files in own.items():
        chain, parent = [], ((metadata or {}).get(name) or {}).get('inherit')
        while parent in own and parent not in chain and parent != name:
            chain.append(parent)
            parent = (metadata.get(parent) or {}).get('inherit')
        rows.append({'agent': name, 'files': files} if metadata is None else {
            'agent': name, 'files': files, 'inherits': chain,
            'promptMemoryBytes': sum(files.values()) + sum(sum(own[item].values()) for item in chain),
        })
    result = {'agents': rows}
    for name in ('00_SYSTEM.local.md', '00_SYSTEM.md'):
        if (agents / name).is_file():
            result[name] = (agents / name).stat().st_size
    return result


def timers(state):
    rows = read_json(state / 'timers.json')
    rows = rows.get('timers', []) if isinstance(rows, dict) else rows
    failing = []
    for row in rows:
        runs = row.get('recentRuns') or []
        failed = [run for run in runs if run.get('outcome') == 'failed']
        if failed:
            failing.append({
                'id': row.get('id'), 'session': row.get('sessionId'), 'schedule': row.get('cron') or 'once',
                'paused': bool(row.get('paused')), 'recentRuns': len(runs), 'failed': len(failed),
                'latestRun': runs[0].get('outcome'), 'lastFailure': when(failed[0]['at']),
                'error': short(failed[0].get('error', '')),
            })
    return {'total': len(rows), 'withFailures': failing}


def model_requests(state, since):
    path = state / 'llm-request-journal.sqlite'
    if not path.is_file():
        return {'note': 'no request journal'}
    database = sqlite3.connect(path.resolve().as_uri() + '?mode=ro', uri=True)
    try:
        # The journal can hold many gigabytes and has no index on request_id in the attempt tables:
        # read both from their newest rows, and the error, stored after the large result, only for failures.
        newest = database.execute(
            'SELECT rowid,request_id,attempt,completed_at,outcome FROM llm_journal_attempt_results ORDER BY rowid DESC LIMIT ?',
            (RECENT_RESULTS,)).fetchall()
        rows = [row for row in newest if row[3] >= since]
        failed = [row for row in rows if row[4] == 'failure']
        models = {}
        if failed:
            models = {(request, attempt): model for request, attempt, model in database.execute(
                'SELECT request_id,attempt,concrete_model_id FROM llm_journal_attempt_starts ORDER BY rowid DESC LIMIT ?',
                (RECENT_RESULTS + 1000,))}
        details = []
        for row, request, attempt, at, _ in failed:
            error = database.execute('SELECT substr(error_json,1,2000) FROM llm_journal_attempt_results WHERE rowid=?', (row,)).fetchone()
            session = database.execute('SELECT session_id FROM llm_journal_requests WHERE request_id=?', (request,)).fetchone()
            details.append((at, error and error[0], session and session[0], models.get((request, attempt))))
    finally:
        database.close()
    groups = {}
    for at, error, session, model in details:
        try:
            parsed = json.loads(error or '{}')
            error = parsed.get('message') or parsed if isinstance(parsed, dict) else parsed
        except ValueError:
            pass
        group = groups.setdefault((model, short(error)), {'count': 0, 'last': 0, 'sessions': set()})
        group['count'] += 1
        group['last'] = max(group['last'], at)
        group['sessions'].add(session)
    failures = [
        {'model': model, 'error': error, 'count': group['count'], 'last': when(group['last']), 'sessions': sorted(filter(None, group['sessions']))[:5]}
        for (model, error), group in sorted(groups.items(), key=lambda item: -item[1]['count'])
    ]
    result = {'attempts': len(rows), 'failedAttempts': sum(item['count'] for item in failures), 'failures': failures[:10]}
    if len(rows) == RECENT_RESULTS:
        result['note'] = f'only the newest {RECENT_RESULTS} attempts, since {when(rows[-1][3])}; not the whole period'
    return result


def channel_errors(state):
    """Channel failures in the current log, which Main writes as `Channel <id>: <error>`."""
    counts, last = collections.Counter(), {}
    try:
        with open(state / 'logs/foxwarm.log', encoding='utf-8', errors='replace') as log:
            for line in log:
                match = re.match(r'\[([^\]]+)\] (?:WARN|ERROR)[^:]*: (Channel [^:]+: .*)', line)
                if match:
                    key = short(match[2])
                    counts[key] += 1
                    last[key] = match[1]
    except FileNotFoundError:
        pass
    return [{'error': key, 'count': count, 'last': last[key]} for key, count in counts.most_common(10)]


def channel_types(state):
    """Channel ID to type from the `channels:` block of config.yaml. The type defaults to the ID."""
    types, inside, indent, current, child = {}, False, None, None, None
    try:
        lines = (state / 'config.yaml').read_text(encoding='utf-8').splitlines()
    except FileNotFoundError:
        return types
    for line in lines:
        match = re.match(r'( *)["\']?([^\s"\'#:]+)["\']?:(.*)$', line)
        if not match:
            continue
        depth, key, value = len(match[1]), match[2], match[3].split(' #')[0].strip().strip('"\'')
        if depth == 0:
            inside, indent = key == 'channels', None
        elif inside and (indent is None or depth <= indent):
            indent, current, child = depth, key, None
            types[key] = key
        elif inside:
            child = child or depth
            if depth == child and key == 'type' and value:
                types[current] = value
    return types


def chats(state, metadata):
    """Outside chats that deliver into a Session, with the rules on that Agent and its creators."""
    types = channel_types(state)
    names = {}
    path = state / 'catalog.sqlite'
    if path.is_file():
        database = sqlite3.connect(path.resolve().as_uri() + '?mode=ro', uri=True)
        try:
            names = dict(database.execute('SELECT session_id,agent FROM session_catalog'))
        finally:
            database.close()
    rows, unknown = [], set()
    for target, binding in (read_json(state / 'channels.json').get('channels') or {}).items():
        binding = {'sessionId': binding} if isinstance(binding, str) else binding
        session = binding.get('sessionId')
        channel = target.split(':')[0]
        kind = types.get(channel, channel)
        if not session or binding.get('mode') in ('send-only', 'push-only') or kind in INTERNAL_CHANNELS:
            continue
        if kind not in EXTERNAL_CHANNELS:
            unknown.add(channel)
            continue
        agent = names.get(session, session.split('/')[0])
        layers, current, seen = [], agent, set()
        while current and current not in seen:
            seen.add(current)
            if ((metadata or {}).get(current) or {}).get('rules'):
                layers.append(current)
            current = ((metadata or {}).get(current) or {}).get('createdBy')
        rows.append({
            'chat': target, 'session': session, 'agent': agent,
            'everyoneAllowed': bool(binding.get('dangerouslyAllowAllUsers')),
            'agentsWithRules': 'unknown' if metadata is None else layers,
        })
    return {'external': rows, **({'channelsOfUnknownType': sorted(unknown)} if unknown else {})}


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('data_root', type=Path)
    parser.add_argument('--agents-dir', type=Path, help='Agent directory, when it is not DATA_ROOT/agents')
    parser.add_argument('--days', type=float, default=7, help='how far back to look at model requests (default 7)')
    options = parser.parse_args()
    root = options.data_root.resolve()
    state = root / 'state'
    agents = (options.agents_dir or root / 'agents').resolve()
    if not state.is_dir():
        parser.error(f'{root} is not a data root: it has no state/')
    if not agents.is_dir():
        parser.error(f'no Agent directory at {agents}; pass --agents-dir')
    report = {'dataRoot': str(root)}
    # None means that inheritance and rules are unknown, which differs from having none.
    metadata = None
    try:
        metadata = read_json(state / 'agents.json')
        metadata = metadata.get('agents', metadata)
    except (OSError, ValueError, AttributeError) as error:
        report['agentSettings'] = {'unreadable': short(error), 'note': 'inheritance and Agent rules were not checked'}
    disk = shutil.disk_usage(root)
    sections = {
        'running': lambda: running(state),
        'disk': lambda: {'freeGB': round(disk.free / 1e9, 1), 'usedPercent': round(100 * disk.used / disk.total)},
        'memory': lambda: memory(root, agents, metadata),
        'timers': lambda: timers(state),
        'modelRequests': lambda: model_requests(state, (time.time() - options.days * 86400) * 1000),
        'channelErrors': lambda: channel_errors(state),
        'chats': lambda: chats(state, metadata),
    }
    for name, section in sections.items():
        # One unreadable file leaves the other sections usable.
        try:
            report[name] = section()
        except (OSError, ValueError, KeyError, AttributeError, sqlite3.Error) as error:
            report[name] = {'unreadable': short(error)}
    # A Windows code page may not hold every character, and PowerShell may misread UTF-8.
    utf8 = (sys.stdout.encoding or '').lower().replace('-', '') == 'utf8' and os.name != 'nt'
    print(json.dumps(report, ensure_ascii=not utf8, indent=1))


if __name__ == '__main__':
    main()
