"""One mapping from (user, project) to a storage scope name (Graphiti group, Cognee dataset).

The owner user keeps the names that predate multi-user support (no migration):
``<prefix><project>`` and ``global``, with any character outside ``[A-Za-z0-9_-]`` in
the project replaced by ``_`` as before (``ml.demo-bot`` -> ``ml_demo-bot``), so the
owner's existing groups keep working and no owner project name is rejected. Every other
user gets the same name under a ``user__<user>__`` qualifier, and for them (and for
sandbox bindings, see `check_project`) names are never sanitised: a project or user that
is not already canonical, or that would collide with another scope, is rejected.
"""

import re

DEFAULT_OWNER_USER = "owner"
GLOBAL_SCOPE = "global"
USER_QUALIFIER = "user__"

_CANONICAL = re.compile(r"[A-Za-z0-9_-]+")


def check_user(user: str) -> str:
    """Canonical user name that cannot make a qualified name ambiguous (no ``__``,
    no trailing ``_``: ``user__a___b`` must not read as both a/_b and a_/b)."""
    if not _CANONICAL.fullmatch(user) or "__" in user or user.endswith("_"):
        raise ValueError(
            f"invalid user {user!r}: use [A-Za-z0-9_-] without '__' or a trailing '_'"
        )
    return user


def check_project(project: str) -> str:
    if not _CANONICAL.fullmatch(project):
        raise ValueError(f"invalid project {project!r}: only [A-Za-z0-9_-] is allowed")
    if project == GLOBAL_SCOPE or project.startswith(USER_QUALIFIER):
        raise ValueError(f"project {project!r} is reserved")
    return project


def _sanitise(project: str) -> str:
    return re.sub(r"[^A-Za-z0-9_-]", "_", project)


def scope_name(
    user: str | None, project: str | None, owner: str = DEFAULT_OWNER_USER, prefix: str = ""
) -> str:
    """Scope for `project` (None/empty = the user's global scope) of `user` (None = owner).

    `prefix` is the arm's own project prefix for the owner (Cognee: ``project_``).
    The owner's project is sanitised (never rejected); any other user's project must pass
    `check_project`. Raises ValueError for a non-owner's non-canonical or reserved project
    or an invalid user.
    """
    if user is None or user == owner:
        return prefix + _sanitise(project) if project else GLOBAL_SCOPE
    base = prefix + check_project(project) if project else GLOBAL_SCOPE
    return f"{USER_QUALIFIER}{check_user(user)}__{base}"
