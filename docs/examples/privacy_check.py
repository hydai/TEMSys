"""Offline equality checks on fictional TEM records. No input files or network."""

from collections import defaultdict
from dataclasses import dataclass


@dataclass(frozen=True)
class Article:
    title: str
    contact: str
    recipient: str
    access_key: str


# A and B belong to one synthetic writer. C belongs to a second writer.
# Their identity is deliberately absent from the candidate service records.
A = Article("title:A", "box:A", "wallet:A", "key:A")
B = Article("title:B", "box:B", "wallet:B", "key:B")
C = Article("title:C", "box:C", "wallet:C", "key:C")
KNOWN = [
    ("person:1", "email:usual", "wallet:usual", "account:usual"),
    ("person:2", "account:other"),
]


def records(article: Article, *, email: bool = False) -> list[tuple[str, ...]]:
    # Each tuple joins identifiers visible together. Do not add shared
    # constants such as "published", token amount or the TEM sender address.
    rows = [
        (article.title, article.contact, article.access_key),
        (article.title, article.recipient),  # SubmissionRegistered
        (article.recipient, article.title),  # RoyaltyClaimed
    ]
    if email:
        # The sender can observe the destination, subject and recipient field.
        rows.append((article.title, article.recipient, "email:usual"))
    return rows


def reachable(rows: list[tuple[str, ...]], start: str) -> set[str]:
    edges: dict[str, set[str]] = defaultdict(set)
    for row in KNOWN + rows:
        for item in row:
            edges[item].update(row)
    seen = set()
    pending = [start]
    while pending:
        item = pending.pop()
        if item not in seen:
            seen.add(item)
            pending.extend(edges[item] - seen)
    return seen


def main() -> None:
    clean = records(A) + records(B) + records(C)
    # Expected columns: can reach a known identity, can join another article.
    cases = [
        ("per-article only", clean, False, False),
        ("usual email", records(A, email=True) + records(B) + records(C), True, False),
        ("shared login log", clean + [(A.access_key, "account:usual")], True, False),
        ("recipient update", clean + [(A.title, A.recipient, "wallet:usual")], True, False),
        ("reused key", clean + [(B.title, A.access_key)], False, True),
        ("reused recipient", clean + [(B.title, A.recipient)], False, True),
        ("restored mail backup", clean + [(A.contact, "email:usual")], True, False),
        ("joined access logs", clean + [(A.contact, "trace:1"), ("trace:1", "account:usual")], True, False),
    ]
    print("case | known identity | second article | article wallet")
    for name, rows, expected_identity, expected_other in cases:
        found = reachable(rows, A.title)
        observed = (
            bool(found & {"person:1", "person:2"}),
            B.title in found,
            A.recipient in found,
        )
        print(name, *("yes" if value else "no" for value in observed), sep=" | ")
        if observed != (expected_identity, expected_other, True) or C.title in found:
            raise SystemExit(f"Unexpected linkage in {name}")
    print(f"{len(cases)} synthetic cases matched. This is not an anonymity proof.")


if __name__ == "__main__":
    main()
