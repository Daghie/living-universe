# P3 of the owner's UI framework request (25 Nov 2026): the headless preview tool.
# Run alone, stdlib only:
#
#   python3 -I server/tests/helpers/playerCorp/corp_window_preview_test.py
#
# Set TMPDIR to an drive1/drive2 folder first (the owner's NVMe ban keeps LU files off /tmp):
# its artifacts are throwaway render dumps of a few KB each.
#
# The rows: the tool draws the P2 pilot page (Corp > Production > Goals) from a mock
# GetCorp JSON to a text dump and an SVG; the mock JSON is the data the page shows; a
# changed layout changes the render (the bite: only the layout file moves); two runs are
# byte-identical; and with no layout files the page draws its own code and says so.
# No client, no server, no world: the tool uses the render harness's stand-in widgets.

import hashlib
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
import xml.etree.ElementTree as ElementTree

HERE = os.path.dirname(os.path.abspath(__file__))
TOOL = os.path.join(HERE, 'corp_window_preview.py')
MOCK = os.path.join(HERE, 'mock_getcorp_plans.json')
CLIENT = os.path.join(HERE, '..', '..', '..', 'src', '_secondary', 'luCommand', 'client')
LAYOUT = os.path.join(CLIENT, 'layouts', 'production.goals.json')


def run_preview(out, *args):
    command = [sys.executable, '-I', TOOL, '--corp', MOCK, '--out', out] + list(args)
    return subprocess.run(command, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                          universal_newlines=True, timeout=240)


def read(path):
    with io.open(path, encoding='utf-8') as handle:
        return handle.read()


def digest(path):
    with open(path, 'rb') as handle:
        return hashlib.sha256(handle.read()).hexdigest()


class PreviewTest(unittest.TestCase):
    def setUp(self):
        self.out = tempfile.mkdtemp(prefix='lu-preview-')
        self.addCleanup(shutil.rmtree, self.out, True)

    def artifact(self, name):
        return os.path.join(self.out, name)

    def draw(self, *args):
        run = run_preview(self.out, *args)
        self.assertEqual(run.returncode, 0, run.stdout)
        return read(self.artifact('production-goals.txt'))

    # R1
    def test_renders_the_pilot_page_from_the_mock_json(self):
        run = run_preview(self.out)
        self.assertEqual(run.returncode, 0, run.stdout)
        self.assertIn('layout: production.goals applied', run.stdout)
        self.assertIn('problems: 0', run.stdout)
        text = read(self.artifact('production-goals.txt'))
        for want in ('Athanor Works', 'Athanor for reactions', 'Kryos for the haulers',
                     'Venture starter hulls', 'SHIP ORDERS', 'Ship for Pilot One: Venture',
                     'SHORT OR BLOCKED', 'NEEDS THE CEO', 'One project is waiting on a blueprint decision.',
                     'Deliveries wait 95 min for a Hauler and it keeps rising.', 'Blocked', 'Waiting'):
            self.assertIn(want, text)
        tree = ElementTree.parse(self.artifact('production-goals.svg'))
        self.assertEqual(tree.getroot().tag, '{http://www.w3.org/2000/svg}svg')
        svg = read(self.artifact('production-goals.svg'))
        self.assertIn('Athanor for reactions', svg)
        self.assertIn('Ship orders'.upper(), svg)
        with io.open(MOCK, encoding='utf-8') as handle:
            mock = json.load(handle)
        with io.open(self.artifact('production-goals.mock.json'), encoding='utf-8') as handle:
            drawn = json.load(handle)
        self.assertEqual(drawn, mock['corp'])

    # R2
    def test_the_mock_json_is_the_data_the_page_shows(self):
        baseline = self.draw()
        self.assertIn('Athanor for reactions', baseline)
        with io.open(MOCK, encoding='utf-8') as handle:
            mock = json.load(handle)
        mock['corp']['plans']['goals'][0]['name'] = 'Foundry for reactions'
        changed_mock = os.path.join(self.out, 'changed.json')
        with io.open(changed_mock, 'w', encoding='utf-8') as handle:
            handle.write(json.dumps(mock))
        text = self.draw('--corp', changed_mock)
        self.assertIn('Foundry for reactions', text)
        self.assertNotIn('Athanor for reactions', text)
        self.assertNotEqual(text, baseline)

    # R3: the bite. Only the layout file moves; the render must follow it.
    def test_a_layout_change_changes_the_render(self):
        baseline = self.draw()
        self.assertIn('text="GOALS"', baseline)
        with io.open(LAYOUT, encoding='utf-8') as handle:
            layout = json.load(handle)
        layout['blocks'][0]['items'][0]['caption'] = 'Projects'
        changed_layout = os.path.join(self.out, 'changed-layout.json')
        with io.open(changed_layout, 'w', encoding='utf-8') as handle:
            handle.write(json.dumps(layout))
        run = run_preview(self.out, '--layout', changed_layout)
        self.assertEqual(run.returncode, 0, run.stdout)
        self.assertIn('layout: production.goals applied', run.stdout)
        text = read(self.artifact('production-goals.txt'))
        self.assertIn('text="PROJECTS"', text)
        self.assertNotIn('text="GOALS"', text)
        self.assertIn('Athanor for reactions', text)
        self.assertNotEqual(text, baseline)

    # R4
    def test_two_runs_are_byte_identical(self):
        first = self.draw()
        first_sums = dict((name, digest(self.artifact(name)))
                          for name in ('production-goals.txt', 'production-goals.svg', 'production-goals.mock.json'))
        second = self.draw()
        for name, wanted in first_sums.items():
            self.assertEqual(digest(self.artifact(name)), wanted, name)
        self.assertEqual(second, first)

    # R5
    def test_without_layout_files_the_page_draws_its_own_code(self):
        run = run_preview(self.out, '--no-layouts')
        self.assertEqual(run.returncode, 0, run.stdout)
        self.assertIn('layouts: none', run.stdout)
        self.assertIn('layout: production.goals fallback', run.stdout)
        self.assertIn('problems: 0', run.stdout)
        text = read(self.artifact('production-goals.txt'))
        self.assertIn('Athanor for reactions', text)
        self.assertIn('SHIP ORDERS', text)


if __name__ == '__main__':
    unittest.main(verbosity=2)
