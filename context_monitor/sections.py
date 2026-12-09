"""Classify the system prompt into labeled sections.

Marker table verified against hermes-agent v1.0.0 on 2026-12-09:
- "# Project Context" (agent/prompt_builder.py:1805)
- "<available_skills>" (agent/prompt_builder.py:1349)
- "MEMORY (your personal notes)" (tools/memory_tool_store.py:22-23)
- "USER PROFILE (who the user is)" (tools/memory_tool_store.py:22-23)
- "# Hermes runtime environment" (agent/prompt_builder.py:1040)

Classification is best-effort. Unmatched text lands in "unclassified".
"""

MARKERS = (
    ("project context", "# Project Context"),
    ("skills index", "<available_skills>"),
    ("memory", "MEMORY (your personal notes)"),
    ("user profile", "USER PROFILE (who the user is)"),
    ("runtime environment", "# Hermes runtime environment"),
)


def classify(prompt):
    """Return [{"label", "start", "end", "text"}] tiling the whole prompt.

    The leading block before the first marker is the identity section.
    An empty or None prompt yields an empty list.
    """
    if not prompt:
        return []
    hits = []
    for label, marker in MARKERS:
        index = prompt.find(marker)
        if index >= 0:
            hits.append((index, label))
    if not hits:
        return [{"label": "unclassified", "start": 0, "end": len(prompt), "text": prompt}]
    hits.sort()
    sections = []
    first = hits[0][0]
    if first > 0:
        sections.append({
            "label": "identity",
            "start": 0,
            "end": first,
            "text": prompt[:first],
        })
    for position, (index, label) in enumerate(hits):
        end = hits[position + 1][0] if position + 1 < len(hits) else len(prompt)
        sections.append({
            "label": label,
            "start": index,
            "end": end,
            "text": prompt[index:end],
        })
    return sections