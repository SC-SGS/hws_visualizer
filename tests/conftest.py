from __future__ import annotations

import json
import re
from pathlib import Path

import pytest

FIXTURES = Path(__file__).resolve().parent / "fixtures"


@pytest.fixture
def fixture_path():
    def get(name: str) -> Path:
        p = FIXTURES / name
        assert p.is_file(), p
        return p
    return get


def extract_js_var(html: str, name: str):
    """Parse the JSON literal assigned to ``var <name> = ...;`` in the report's inline script."""
    m = re.search(rf"var {name} = (.*?);\n", html)
    assert m, f"var {name} not found"
    return json.loads(m.group(1), parse_constant=lambda c: float(c))


@pytest.fixture
def js_var():
    return extract_js_var
