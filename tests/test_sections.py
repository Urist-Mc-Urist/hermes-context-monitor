"""Classifier tests: marker table, unknown prompts, empty prompt, reorder."""

from context_monitor.sections import MARKERS, classify


def test_empty_prompt():
    assert classify("") == []
    assert classify(None) == []


def test_unknown_prompt_is_one_unclassified_block():
    sections = classify("some text with no known marker")
    assert len(sections) == 1
    assert sections[0]["label"] == "unclassified"
    assert sections[0]["text"] == "some text with no known marker"


def test_identity_leads_before_first_marker():
    prompt = "SOUL.md identity block\n\n# Project Context\nrules here"
    sections = classify(prompt)
    assert sections[0]["label"] == "identity"
    assert sections[0]["text"] == "SOUL.md identity block\n\n"
    assert sections[1]["label"] == "project context"


def test_full_marker_table_tiles_the_prompt():
    prompt = (
        "identity text\n"
        "# Project Context\nproject rules\n"
        "<available_skills>\nskill index\n</available_skills>\n"
        "MEMORY (your personal notes) [40%]\nmemory entries\n"
        "USER PROFILE (who the user is) [10%]\nprofile entries\n"
        "# Hermes runtime environment\nhost facts\n"
    )
    sections = classify(prompt)
    labels = [section["label"] for section in sections]
    assert labels == [
        "identity", "project context", "skills index", "memory",
        "user profile", "runtime environment",
    ]
    # Spans tile the prompt exactly.
    covered = sum(section["end"] - section["start"] for section in sections)
    assert covered == len(prompt)
    # Each section starts where the previous ended.
    for previous, current in zip(sections, sections[1:]):
        assert previous["end"] == current["start"]


def test_reordered_markers_still_sort_by_position():
    prompt = "# Hermes runtime environment\nfacts\n# Project Context\nrules"
    sections = classify(prompt)
    assert sections[0]["label"] == "runtime environment"
    assert sections[1]["label"] == "project context"


def test_missing_markers_drop_their_sections():
    prompt = "# Project Context\nonly project rules"
    sections = classify(prompt)
    assert [section["label"] for section in sections] == ["project context"]


def test_marker_table_matches_design_doc():
    labels = {label for label, _ in MARKERS}
    assert labels == {
        "project context", "skills index", "memory", "user profile",
        "runtime environment",
    }