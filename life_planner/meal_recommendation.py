"""Offline meal-candidate grounding boundary.

This module does not find recipes, call a provider, read account storage, or
certify dietary or allergy safety. Candidate selections contain only pointers;
every displayed recipe field is copied from an explicit, versioned
``RecipeSnapshot`` supplied by a trusted caller. That source must itself
contain complete recipe ingredient facts and declared dietary tags. This
contract can check those facts against the per-request pantry and saved meal
preferences, but it does not establish that a recipe source is medically safe.
"""

from dataclasses import dataclass
import re
from typing import Mapping


MAX_INGREDIENTS = 50
MAX_SOURCE_INGREDIENTS = 500
MAX_SOURCE_RECIPES = 500
MAX_CANDIDATES = 50
MAX_RECOMMENDATIONS = 3
MAX_PREFERENCE_VALUES = 50
_ID = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
_PREFERENCE_KEYS = (
    "dietary_restrictions",
    "allergies",
    "avoided_ingredients",
    "preferred_cuisines",
)


class InvalidMealRecommendation(ValueError):
    """A supplied pantry, preference snapshot, recipe source, or selection is invalid."""


@dataclass(frozen=True)
class IngredientSnapshot:
    """The bounded ingredients explicitly available for one request."""

    revision: int
    ingredients: tuple[Mapping, ...]


@dataclass(frozen=True)
class RecipeSnapshot:
    """Versioned data from a trusted recipe source.

    ``ingredient_catalog`` records canonical source ingredient IDs and names.
    Each recipe's ``ingredient_ids`` must list its complete required set, and
    ``dietary_tags`` are source-declared metadata, not an allergy guarantee.
    Trust in the source and completeness of its records is the caller's
    responsibility; all fields are still strictly validated before use.
    """

    revision: int
    ingredient_catalog: tuple[Mapping, ...]
    recipes: tuple[Mapping, ...]


@dataclass(frozen=True)
class RecipeIngredient:
    id: str
    name: str


@dataclass(frozen=True)
class MealCandidate:
    id: str
    recipe_revision: int
    name: str
    ingredients: tuple[RecipeIngredient, ...]
    cuisine: str | None
    dietary_tags: tuple[str, ...]


@dataclass(frozen=True)
class MealRecommendation:
    ingredient_revision: int
    preference_revision: int
    recipe_source_revision: int
    candidates: tuple[MealCandidate, ...]
    provenance: str


@dataclass(frozen=True)
class MissingMealContext:
    """A clarification result; candidates is always empty."""

    type: str
    question: str
    candidates: tuple[MealCandidate, ...] = ()


def _text(value, maximum: int, label: str) -> str:
    if (type(value) is not str or not value or value != value.strip()
            or len(value) > maximum
            or any(ord(char) < 32 or ord(char) == 127 for char in value)):
        raise InvalidMealRecommendation(f"Invalid {label}")
    try:
        value.encode("utf-8")
    except UnicodeEncodeError:
        raise InvalidMealRecommendation(f"Invalid {label}") from None
    return value


def _normalize(value: str) -> str:
    """Normalize spelling for exact comparisons without expanding aliases."""
    return " ".join(value.casefold().split())


def _revision(value, label: str) -> int:
    if type(value) is not int or not 0 <= value <= 2**63 - 1:
        raise InvalidMealRecommendation(f"Invalid {label}")
    return value


def _string_values(value, label: str) -> tuple[str, ...]:
    if not isinstance(value, list) or len(value) > MAX_PREFERENCE_VALUES:
        raise InvalidMealRecommendation(f"Invalid {label}")
    # Saved preferences may contain surrounding/internal whitespace because the
    # account preference contract stores user-entered phrases. Normalize only
    # for matching; preserve the original text for provenance.
    values = []
    for item in value:
        if (type(item) is not str or not item.strip() or len(item) > 100
                or any(ord(char) < 32 or ord(char) == 127 for char in item)):
            raise InvalidMealRecommendation(f"Invalid {label}")
        try:
            item.encode("utf-8")
        except UnicodeEncodeError:
            raise InvalidMealRecommendation(f"Invalid {label}") from None
        values.append(item)
    values = tuple(values)
    normalized = tuple(_normalize(item) for item in values)
    if len(set(normalized)) != len(normalized):
        raise InvalidMealRecommendation(f"Duplicate {label}")
    return values


def _saved_meal_preferences(snapshot):
    """Validate a saved `{revision, meal}` snapshot or its storage object."""
    if isinstance(snapshot, Mapping):
        if set(snapshot) != {"revision", "meal"}:
            raise InvalidMealRecommendation("Invalid saved preference snapshot fields")
        revision, meal = snapshot["revision"], snapshot["meal"]
    else:
        revision = getattr(snapshot, "revision", None)
        meal = getattr(snapshot, "meal", None)
    revision = _revision(revision, "preference revision")
    if not isinstance(meal, Mapping) or set(meal) != set(_PREFERENCE_KEYS):
        raise InvalidMealRecommendation("Invalid saved meal preference group")
    values = {key: _string_values(meal[key], key) for key in _PREFERENCE_KEYS}
    return revision, values


def _ingredient_snapshot(snapshot):
    if not isinstance(snapshot, IngredientSnapshot):
        raise InvalidMealRecommendation("An ingredient snapshot is required")
    revision = _revision(snapshot.revision, "ingredient revision")
    ingredients = snapshot.ingredients
    if not isinstance(ingredients, (list, tuple)) or len(ingredients) > MAX_INGREDIENTS:
        raise InvalidMealRecommendation("Invalid ingredient snapshot")
    by_id = {}
    names = set()
    for ingredient in ingredients:
        if not isinstance(ingredient, Mapping) or set(ingredient) != {"id", "name"}:
            raise InvalidMealRecommendation("Invalid ingredient fields")
        identifier = _text(ingredient["id"], 64, "ingredient ID")
        if not _ID.fullmatch(identifier) or identifier in by_id:
            raise InvalidMealRecommendation("Duplicate or invalid ingredient ID")
        name = _text(ingredient["name"], 100, "ingredient name")
        normalized_name = _normalize(name)
        if normalized_name in names:
            raise InvalidMealRecommendation("Duplicate or ambiguous ingredient name")
        names.add(normalized_name)
        by_id[identifier] = name
    return revision, by_id


def _recipe_snapshot(snapshot):
    """Validate and copy every source fact so selections cannot supply them."""
    if snapshot is None:
        return None
    if not isinstance(snapshot, RecipeSnapshot):
        raise InvalidMealRecommendation("A versioned trusted recipe snapshot is required")
    revision = _revision(snapshot.revision, "recipe source revision")
    catalog = snapshot.ingredient_catalog
    recipes = snapshot.recipes
    if not isinstance(catalog, (list, tuple)) or len(catalog) > MAX_SOURCE_INGREDIENTS:
        raise InvalidMealRecommendation("Invalid recipe ingredient catalog")
    if not isinstance(recipes, (list, tuple)) or len(recipes) > MAX_SOURCE_RECIPES:
        raise InvalidMealRecommendation("Invalid recipe snapshot")

    ingredients_by_id = {}
    normalized_names = {}
    for ingredient in catalog:
        if not isinstance(ingredient, Mapping) or set(ingredient) != {"id", "name"}:
            raise InvalidMealRecommendation("Invalid recipe ingredient facts")
        identifier = _text(ingredient["id"], 64, "recipe ingredient ID")
        if not _ID.fullmatch(identifier) or identifier in ingredients_by_id:
            raise InvalidMealRecommendation("Duplicate or invalid recipe ingredient ID")
        name = _text(ingredient["name"], 100, "recipe ingredient name")
        normalized = _normalize(name)
        if normalized in normalized_names:
            raise InvalidMealRecommendation("Ambiguous recipe ingredient name")
        fact = RecipeIngredient(identifier, name)
        ingredients_by_id[identifier] = fact
        normalized_names[normalized] = identifier

    recipes_by_id = {}
    for recipe in recipes:
        expected = {"id", "revision", "name", "ingredient_ids", "cuisine", "dietary_tags"}
        if not isinstance(recipe, Mapping) or set(recipe) != expected:
            raise InvalidMealRecommendation("Invalid trusted recipe fields")
        identifier = _text(recipe["id"], 64, "recipe ID")
        if not _ID.fullmatch(identifier) or identifier in recipes_by_id:
            raise InvalidMealRecommendation("Duplicate or invalid recipe ID")
        recipe_revision = _revision(recipe["revision"], "recipe revision")
        name = _text(recipe["name"], 120, "recipe name")
        ingredient_ids = recipe["ingredient_ids"]
        if (not isinstance(ingredient_ids, list) or not 1 <= len(ingredient_ids) <= MAX_INGREDIENTS
                or any(type(value) is not str or not _ID.fullmatch(value) for value in ingredient_ids)):
            raise InvalidMealRecommendation("Invalid complete recipe ingredient list")
        if len(set(ingredient_ids)) != len(ingredient_ids):
            raise InvalidMealRecommendation("Duplicate required recipe ingredient")
        if any(value not in ingredients_by_id for value in ingredient_ids):
            raise InvalidMealRecommendation("Recipe references an unknown source ingredient")
        cuisine = None if recipe["cuisine"] is None else _text(recipe["cuisine"], 80, "recipe cuisine")
        tags = _string_values(recipe["dietary_tags"], "recipe dietary tag")
        recipes_by_id[identifier] = MealCandidate(
            identifier,
            recipe_revision,
            name,
            tuple(ingredients_by_id[value] for value in ingredient_ids),
            cuisine,
            tags,
        )
    return revision, ingredients_by_id, normalized_names, recipes_by_id


def _clarification(question: str) -> MissingMealContext:
    return MissingMealContext("clarification", question)


def validate_meal_recommendations(
    ingredients, preferences, recipe_snapshot, selections
) -> MealRecommendation | MissingMealContext:
    """Resolve untrusted recipe selections only through trusted source records.

    ``ingredients`` is the explicit per-request pantry snapshot. ``preferences``
    is the saved meal preference snapshot. ``recipe_snapshot`` must be a
    versioned source trusted by the caller and contain complete ingredient
    requirements plus source-declared dietary tags. ``selections`` contains
    only ``recipe_id``, ``recipe_revision``, and ``recipe_source_revision``;
    names, ingredients, cuisine, and tags supplied in a selection are rejected.

    Every required source ingredient must have an exact ID and normalized name
    match in the request pantry. Avoidance terms must resolve by normalized
    exact name in the trusted source catalog; an unresolved term returns a
    clarification rather than silently allowing candidates. No aliases or food
    ontology are inferred. Allergy notes always return clarification because
    the source cannot establish labeling or cross-contact safety.
    """
    preference_revision, saved = _saved_meal_preferences(preferences)
    if ingredients is None or ingredients == [] or ingredients == ():
        return _clarification("What ingredients are available for this meal? No pantry is assumed.")
    ingredient_revision, pantry_by_id = _ingredient_snapshot(ingredients)
    if not pantry_by_id:
        return _clarification("What ingredients are available for this meal? No pantry is assumed.")
    if recipe_snapshot is None:
        return _clarification("No trusted recipe source was supplied, so there are no meal candidates to review.")
    source_revision, source_ingredients, source_names, recipes_by_id = _recipe_snapshot(recipe_snapshot)
    if not recipes_by_id:
        return _clarification("The trusted recipe source has no candidates to review.")
    if saved["allergies"]:
        return _clarification(
            "Saved allergy notes need label and cross-contact review; this contract cannot evaluate them, "
            "so it returned no meal candidates."
        )

    # Resolve every avoidance string against the explicit source catalog. An
    # unknown phrase (such as an unrecognized alias) is ambiguous, not evidence
    # that recipes are free of the avoided item.
    avoided_ids = set()
    for term in saved["avoided_ingredients"]:
        ingredient_id = source_names.get(_normalize(term))
        if ingredient_id is None:
            return _clarification(
                "A saved avoided-ingredient note did not exactly match the trusted source catalog; "
                "please clarify the ingredient name."
            )
        avoided_ids.add(ingredient_id)

    if selections is None or selections == [] or selections == ():
        return _clarification("No recipe selection was supplied, so there are no meal candidates to review.")
    if not isinstance(selections, (list, tuple)) or len(selections) > MAX_CANDIDATES:
        raise InvalidMealRecommendation("Invalid or excessive meal selections")

    seen_recipe_ids = set()
    accepted = []
    missing_pantry_fact = False
    unmet_restriction = False
    required_tags = {_normalize(item) for item in saved["dietary_restrictions"]}
    preferred_cuisines = {_normalize(item) for item in saved["preferred_cuisines"]}
    for selection in selections:
        expected = {"recipe_id", "recipe_revision", "recipe_source_revision"}
        if not isinstance(selection, Mapping) or set(selection) != expected:
            raise InvalidMealRecommendation("Invalid recipe selection fields")
        recipe_id = _text(selection["recipe_id"], 64, "selected recipe ID")
        if not _ID.fullmatch(recipe_id) or recipe_id in seen_recipe_ids:
            raise InvalidMealRecommendation("Duplicate or invalid selected recipe ID")
        seen_recipe_ids.add(recipe_id)
        if _revision(selection["recipe_source_revision"], "selected recipe source revision") != source_revision:
            raise InvalidMealRecommendation("Selection uses a stale recipe source snapshot")
        recipe = recipes_by_id.get(recipe_id)
        if recipe is None:
            raise InvalidMealRecommendation("Selection references an unknown recipe")
        if _revision(selection["recipe_revision"], "selected recipe revision") != recipe.recipe_revision:
            raise InvalidMealRecommendation("Selection uses a stale recipe revision")

        # The candidate does not provide its own ingredient names or tags. The
        # full source ingredient list must be present in this request's pantry.
        pantry_complete = all(
            ingredient.id in pantry_by_id
            and _normalize(pantry_by_id[ingredient.id]) == _normalize(ingredient.name)
            for ingredient in recipe.ingredients
        )
        if not pantry_complete:
            missing_pantry_fact = True
            continue
        recipe_ingredient_ids = {ingredient.id for ingredient in recipe.ingredients}
        if avoided_ids & recipe_ingredient_ids:
            continue
        recipe_tags = {_normalize(tag) for tag in recipe.dietary_tags}
        if required_tags and not required_tags <= recipe_tags:
            unmet_restriction = True
            continue
        accepted.append(recipe)

    if not accepted:
        if missing_pantry_fact:
            return _clarification(
                "A selected recipe requires ingredients not present in the supplied pantry snapshot."
            )
        if unmet_restriction:
            return _clarification(
                "No source recipe declared every saved dietary restriction by exact name; "
                "please review the restriction labels."
            )
        return _clarification(
            "No selected source recipe matched the saved avoided-ingredient notes."
        )

    accepted.sort(key=lambda recipe: (
        0 if recipe.cuisine is not None and _normalize(recipe.cuisine) in preferred_cuisines else 1,
        recipe.id,
    ))
    selected = tuple(accepted[:MAX_RECOMMENDATIONS])
    return MealRecommendation(
        ingredient_revision=ingredient_revision,
        preference_revision=preference_revision,
        recipe_source_revision=source_revision,
        candidates=selected,
        provenance=(
            f"Recipe fields were copied from trusted RecipeSnapshot revision {source_revision}; "
            "the complete source ingredient lists were checked against the supplied pantry, "
            "and saved restrictions/avoids used normalized exact matches only. "
            "Source metadata is not an allergy-safety certification."
        ),
    )


def validate_meal_candidate_order(candidates, candidate_ids) -> tuple[MealCandidate, ...]:
    """Return the trusted candidates in a provider's exact full permutation.

    The provider may only choose order. It cannot omit, duplicate, add, or
    change a recipe. The returned objects are the original validated
    ``MealCandidate`` instances supplied by the deterministic eligibility
    step, not objects reconstructed from model output.
    """
    if not isinstance(candidates, (list, tuple)) or not 1 <= len(candidates) <= MAX_RECOMMENDATIONS:
        raise InvalidMealRecommendation("Invalid meal candidate set")
    if any(not isinstance(candidate, MealCandidate) for candidate in candidates):
        raise InvalidMealRecommendation("Invalid meal candidate set")
    expected = [candidate.id for candidate in candidates]
    if (not isinstance(candidate_ids, (list, tuple))
            or any(type(identifier) is not str or not _ID.fullmatch(identifier)
                   for identifier in candidate_ids)
            or len(candidate_ids) != len(expected)
            or len(set(candidate_ids)) != len(candidate_ids)
            or set(candidate_ids) != set(expected)):
        raise InvalidMealRecommendation("Provider did not return an exact meal candidate permutation")
    by_id = {candidate.id: candidate for candidate in candidates}
    return tuple(by_id[identifier] for identifier in candidate_ids)
