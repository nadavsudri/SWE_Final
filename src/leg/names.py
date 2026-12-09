"""District and place names as the sources give them can carry newlines or double spaces
(e.g. a geoBoundaries name ending in "\\n"). The model, the UI and file keys need one clean form."""


def clean(name) -> str:
    """Collapse every run of whitespace (newlines, tabs) to one space and trim the ends."""
    return " ".join(str(name).split()) if name is not None else ""
