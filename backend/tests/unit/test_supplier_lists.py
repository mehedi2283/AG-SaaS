"""Buyers are labelled with their supplier from list names like "Foodea — U.S. Buyer Prospects"."""

from __future__ import annotations

from app.domain.briefs.service import _suppliers_by_list, supplier_key

MEMBERS = {"12": {"b1", "b2"}, "13": {"b3"}, "15": {"b4"}, "14": {"s1", "s2"}}


def test_a_buyer_list_named_after_a_supplier_labels_its_members() -> None:
    suppliers = [
        {"id": "s1", "name": "Foodea / M.K Food Lion Private Limited"},
        {"id": "s2", "name": "Jindal Home / Jindal Texofab Limited"},
    ]
    lists = [
        {"id": "12", "name": "Foodea — U.S. Buyer Prospects"},
        {"id": "13", "name": "Jindal Home - US Buyer Prospect"},
        {"id": "15", "name": "US BUYER PROSPECT"},  # no supplier named: no label
        {"id": "14", "name": "US Supplier Prospect"},  # not a buyer list
    ]
    links = _suppliers_by_list(MEMBERS, lists, suppliers)
    assert links == {"b1": {"s1"}, "b2": {"s1"}, "b3": {"s2"}}
    assert supplier_key("Foodea / M.K Food Lion Private Limited") == "foodea"
