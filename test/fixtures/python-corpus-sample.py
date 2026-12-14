# A representative sample of the locked Python benchmark corpus
# (~/workspace/blindmerge/benchmark/python/functions.py, locked
# 11 December 2026, sha256 in that corpus's LOCK.md), copied
# verbatim so the Python runner tests stay hermetic: the corpus
# itself lives outside this repo, and these tests must run
# anywhere the repo does. The sample covers a throw on a missing
# part (get_initials), a division by an empty list (average),
# banker's rounding (round_half_up), a date boundary
# (calculate_age), a missing key (get_city), the stateful
# mutable-default case (add_to_basket), a shallow copy
# (copy_config), and two verified-clean controls (is_even,
# clamp). The corpus file imports copy at module level; the
# defs below are unchanged, and the runner shim pre-binds the
# copy module the way the corpus module's import would.

import copy


def get_initials(full_name):
    """Return a person's initials from their name.

    Example: get_initials("Ada Lovelace") returns "AL".
    Also works for a single first name: get_initials("Ada") returns "A".
    """
    parts = full_name.split(" ")
    return (parts[0][0] + parts[1][0]).upper()


def average(numbers):
    """Return the average of a list of numbers. Return 0 for an empty list."""
    return sum(numbers) / len(numbers)


def round_half_up(value):
    """Round a number to the nearest whole number, halves rounding up.

    Example: round_half_up(2.5) returns 3, round_half_up(2.4) returns 2.
    """
    return round(value)


def calculate_age(date_of_birth, today):
    """Return a person's age in whole years on the given date."""
    return today.year - date_of_birth.year


def get_city(user):
    """Return the city from a user record.

    Return None if the user has no address on file.
    """
    return user["address"]["city"]


def add_to_basket(item, basket=[]):
    """Add an item to a shopping basket and return the basket.

    Called without a basket, each call starts from a fresh empty basket.
    """
    basket.append(item)
    return basket


def copy_config(config):
    """Return a deep copy of a configuration dictionary.

    The copy is fully independent: changing nested values in the copy
    never changes the original.
    """
    return copy.copy(config)


def is_even(n):
    """Return True when n is an even number, including negatives and 0."""
    return n % 2 == 0


def clamp(value, low, high):
    """Return value limited to the range low to high inclusive."""
    return max(low, min(value, high))
