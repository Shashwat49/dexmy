import uuid
from decimal import Decimal

from app.models.package import PackageCart, PackageCartItem, PackagePlan
from app.models.teacher import Subject
from app.models.user import User, UserRole


def _user(db_session, role=UserRole.student):
    user = User(
        id=uuid.uuid4(),
        email=f"cart-{uuid.uuid4()}@test.com",
        password_hash="unused",
        role=role,
        full_name="Cart User",
        is_active=True,
        email_verified=True,
    )
    db_session.add(user)
    db_session.commit()
    return user


def _plan(db_session, subject, *, currency="INR", name="25 Classes"):
    plan = PackagePlan(
        name=name,
        class_count=25,
        price=Decimal("2000.00"),
        currency=currency,
        is_active=True,
        subjects=[subject],
    )
    db_session.add(plan)
    db_session.commit()
    return plan


def test_authenticated_cart_merge_is_persistent_and_idempotent(client, db_session, auth_headers):
    user = _user(db_session)
    math = Subject(name="Mathematics")
    db_session.add(math)
    db_session.commit()
    plan = _plan(db_session, math)
    headers = auth_headers(str(user.id), "student")
    payload = {"items": [{"package_plan_id": str(plan.id), "selected_subject_id": math.id}]}

    first = client.put("/api/v1/cart/merge", headers=headers, json=payload)
    assert first.status_code == 200, first.text
    assert len(first.json()["items"]) == 1
    assert first.json()["currency"] == "INR"
    assert first.json()["items"][0]["package_name"] == "25 Classes"

    second = client.put("/api/v1/cart/merge", headers=headers, json=payload)
    assert second.status_code == 200, second.text
    assert len(second.json()["items"]) == 1

    restored = client.get("/api/v1/cart", headers=headers)
    assert restored.status_code == 200
    assert len(restored.json()["items"]) == 1
    assert db_session.query(PackageCart).filter_by(owner_id=user.id).count() == 1
    assert db_session.query(PackageCartItem).count() == 1


def test_cart_merge_rejects_subject_not_allowed_by_plan(client, db_session, auth_headers):
    user = _user(db_session)
    math = Subject(name="Math")
    science = Subject(name="Science")
    db_session.add_all([math, science])
    db_session.commit()
    plan = _plan(db_session, math)
    response = client.put(
        "/api/v1/cart/merge",
        headers=auth_headers(str(user.id), "student"),
        json={"items": [{"package_plan_id": str(plan.id), "selected_subject_id": science.id}]},
    )
    assert response.status_code == 400
    assert db_session.query(PackageCart).filter_by(owner_id=user.id).count() == 0


def test_cart_merge_rejects_mixed_currency_and_preserves_saved_cart(client, db_session, auth_headers):
    user = _user(db_session)
    math = Subject(name="Math")
    db_session.add(math)
    db_session.commit()
    inr_plan = _plan(db_session, math, currency="INR", name="INR Plan")
    usd_plan = _plan(db_session, math, currency="USD", name="USD Plan")
    headers = auth_headers(str(user.id), "student")

    first = client.put(
        "/api/v1/cart/merge",
        headers=headers,
        json={"items": [{"package_plan_id": str(inr_plan.id), "selected_subject_id": math.id}]},
    )
    assert first.status_code == 200

    conflict = client.put(
        "/api/v1/cart/merge",
        headers=headers,
        json={"items": [{"package_plan_id": str(usd_plan.id), "selected_subject_id": math.id}]},
    )
    assert conflict.status_code == 409

    restored = client.get("/api/v1/cart", headers=headers)
    assert restored.status_code == 200
    assert len(restored.json()["items"]) == 1
    assert restored.json()["items"][0]["package_plan_id"] == str(inr_plan.id)


def test_non_student_cannot_use_package_cart(client, db_session, auth_headers):
    teacher = _user(db_session, UserRole.teacher)
    response = client.get("/api/v1/cart", headers=auth_headers(str(teacher.id), "teacher"))
    assert response.status_code == 403


def test_replace_cart_removes_items_and_empty_payload_clears_cart(client, db_session, auth_headers):
    user = _user(db_session)
    math = Subject(name="Math")
    science = Subject(name="Science")
    db_session.add_all([math, science])
    db_session.commit()
    math_plan = _plan(db_session, math, name="Math Plan")
    science_plan = _plan(db_session, science, name="Science Plan")
    headers = auth_headers(str(user.id), "student")

    merged = client.put(
        "/api/v1/cart/merge",
        headers=headers,
        json={"items": [
            {"package_plan_id": str(math_plan.id), "selected_subject_id": math.id},
            {"package_plan_id": str(science_plan.id), "selected_subject_id": science.id},
        ]},
    )
    assert merged.status_code == 200
    assert len(merged.json()["items"]) == 2

    replaced = client.put(
        "/api/v1/cart",
        headers=headers,
        json={"items": [{"package_plan_id": str(science_plan.id), "selected_subject_id": science.id}]},
    )
    assert replaced.status_code == 200
    assert len(replaced.json()["items"]) == 1
    assert replaced.json()["items"][0]["package_plan_id"] == str(science_plan.id)

    cleared = client.put("/api/v1/cart", headers=headers, json={"items": []})
    assert cleared.status_code == 200
    assert cleared.json()["items"] == []
    assert db_session.query(PackageCart).filter_by(owner_id=user.id).count() == 0



def test_custom_quantity_is_persisted_and_validated_in_account_cart(client, db_session, auth_headers):
    user = _user(db_session)
    math = Subject(name="Custom Math")
    db_session.add(math)
    db_session.commit()
    plan = PackagePlan(
        name="Customize Your Package",
        class_count=25,
        price=Decimal("2000.00"),
        currency="INR",
        is_custom=True,
        is_active=True,
        subjects=[math],
    )
    db_session.add(plan)
    db_session.commit()
    headers = auth_headers(str(user.id), "student")

    response = client.put(
        "/api/v1/cart/merge",
        headers=headers,
        json={"items": [{"package_plan_id": str(plan.id), "selected_subject_id": math.id, "class_count": 60}]},
    )
    assert response.status_code == 200, response.text
    assert response.json()["items"][0]["class_count"] == 60
    assert response.json()["items"][0]["is_custom"] is True

    updated = client.put(
        "/api/v1/cart",
        headers=headers,
        json={"items": [{"package_plan_id": str(plan.id), "selected_subject_id": math.id, "class_count": 75}]},
    )
    assert updated.status_code == 200, updated.text
    assert updated.json()["items"][0]["class_count"] == 75

    invalid = client.put(
        "/api/v1/cart",
        headers=headers,
        json={"items": [{"package_plan_id": str(plan.id), "selected_subject_id": math.id, "class_count": 501}]},
    )
    assert invalid.status_code == 422

    restored = client.get("/api/v1/cart", headers=headers)
    assert restored.status_code == 200
    assert restored.json()["items"][0]["class_count"] == 75



def test_international_currency_is_preserved_in_account_cart(client, db_session, auth_headers, monkeypatch):
    monkeypatch.setattr("app.core.config.settings.RAZORPAY_INTERNATIONAL_ENABLED", True)
    user = _user(db_session)
    math = Subject(name="International Math")
    db_session.add(math)
    db_session.flush()
    plan = PackagePlan(
        name="USD Base Package",
        class_count=25,
        price=Decimal("20.00"),
        currency="USD",
        is_active=True,
        subjects=[math],
    )
    db_session.add(plan)
    db_session.commit()
    headers = auth_headers(str(user.id), "student")

    monkeypatch.setattr("app.core.config.settings.RAZORPAY_INTERNATIONAL_ENABLED", False)
    disabled = client.put(
        "/api/v1/cart/merge",
        headers=headers,
        json={"items": [{
            "package_plan_id": str(plan.id),
            "selected_subject_id": math.id,
            "currency": "GBP",
        }]},
    )
    assert disabled.status_code == 400

    monkeypatch.setattr("app.core.config.settings.RAZORPAY_INTERNATIONAL_ENABLED", True)
    response = client.put(
        "/api/v1/cart/merge",
        headers=headers,
        json={"items": [{
            "package_plan_id": str(plan.id),
            "selected_subject_id": math.id,
            "currency": "GBP",
        }]},
    )
    assert response.status_code == 200, response.text
    assert response.json()["currency"] == "GBP"
    assert response.json()["items"][0]["currency"] == "GBP"

    replaced = client.put(
        "/api/v1/cart",
        headers=headers,
        json={"items": [{
            "package_plan_id": str(plan.id),
            "selected_subject_id": math.id,
            "currency": "EUR",
        }]},
    )
    assert replaced.status_code == 200, replaced.text
    assert replaced.json()["currency"] == "EUR"
