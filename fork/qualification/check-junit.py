import re
import sys
from collections import Counter
from pathlib import Path
from xml.etree import ElementTree

mode, scenario_file, *report = sys.argv[1:]
rows = [line.split('\t', 1) for line in Path(scenario_file).read_text(encoding='utf-8').splitlines()]
if not rows or any(len(row) != 2 or row[0] not in ('host', 'packaged') or not row[1] for row in rows):
    sys.exit('Invalid qualification scenario list')
names = [name for _, name in rows]
host = [name for lane, name in rows if lane == 'host']
if not host or len(set(names)) != len(names):
    sys.exit('Empty or duplicate mandatory qualification scenarios')

if mode == 'selector':
    escaped = [re.sub(r'([\\^$.|?*+()\[\]{}])', r'\\\1', name) for name in host]
    print('^(?:' + '|'.join(escaped) + ')$')
else:
    if mode not in ('host', 'packaged') or len(report) != 1:
        sys.exit('Expected host or packaged JUnit report')
    cases = ElementTree.parse(report[0]).findall('.//testcase')
    expected = Counter(host if mode == 'host' else names)
    if mode == 'host':
        cases = [case for case in cases if case.get('name') in expected or case.find('skipped') is None]
    actual = Counter(case.get('name', '') for case in cases)
    bad = [case.get('name', '') for case in cases if any(case.find(tag) is not None for tag in ('failure', 'error', 'skipped'))]
    if actual != expected or bad:
        sys.exit(f'Incomplete qualification: missing={list((expected - actual).elements())}, '
                 f'extra={list((actual - expected).elements())}, unsuccessful={bad}')
