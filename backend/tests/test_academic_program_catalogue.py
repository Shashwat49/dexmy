import uuid

from app.models.academic_program import AcademicProgram
from app.models.admin import AdminAuditLog
from app.models.teacher import Subject
from app.models.user import User, UserRole


def _admin(db_session):
    admin = User(
        id=uuid.uuid4(),
        email=f"academic-admin-{uuid.uuid4()}@test.com",
        password_hash="unused",
        role=UserRole.super_admin,
        full_name="Academic Admin",
        is_active=True,
        email_verified=True,
    )
    db_session.add(admin)
    db_session.commit()
    return admin


def test_public_catalogue_returns_programmes_with_only_configured_subjects(client, db_session):
    math = Subject(name="Catalogue Mathematics")
    unconfigured = AcademicProgram(
        code="catalogue_unconfigured",
        name="Unconfigured Board",
        program_type="board",
        region="Test",
        is_active=True,
    )
    configured = AcademicProgram(
        code="catalogue_configured",
        name="Configured Exam",
        program_type="exam",
        region="Test",
        is_active=True,
        subjects=[math],
    )
    inactive = AcademicProgram(
        code="catalogue_inactive",
        name="Inactive Board",
        program_type="board",
        is_active=False,
    )
    db_session.add_all([math, unconfigured, configured, inactive])
    db_session.commit()

    response = client.get("/api/v1/academic-programs")
    assert response.status_code == 200, response.text
    programs = {item["code"]: item for item in response.json()}
    assert set(programs) == {"catalogue_unconfigured", "catalogue_configured"}
    assert programs["catalogue_unconfigured"]["subjects"] == []
    assert programs["catalogue_configured"]["subjects"] == [{"id": math.id, "name": "Catalogue Mathematics"}]


def test_admin_can_update_programme_subject_mapping_with_audit(client, db_session, auth_headers):
    admin = _admin(db_session)
    math = Subject(name="Mapped Mathematics")
    science = Subject(name="Mapped Science")
    program = AcademicProgram(
        code="mapping_test",
        name="Mapping Test",
        program_type="board",
        is_active=True,
    )
    db_session.add_all([math, science, program])
    db_session.commit()

    response = client.put(
        f"/api/v1/admin/academic-programs/{program.id}/subjects",
        headers=auth_headers(str(admin.id), "super_admin"),
        json={"subject_ids": [math.id, science.id]},
    )
    assert response.status_code == 200, response.text
    assert {item["id"] for item in response.json()["subjects"]} == {math.id, science.id}
    assert db_session.query(AdminAuditLog).filter_by(
        admin_user_id=admin.id,
        action="academic_program.subjects.update",
        resource_id=str(program.id),
    ).count() == 1


def test_admin_cannot_map_unknown_subject(client, db_session, auth_headers):
    admin = _admin(db_session)
    program = AcademicProgram(code="invalid_mapping", name="Invalid Mapping", program_type="exam")
    db_session.add(program)
    db_session.commit()

    response = client.put(
        f"/api/v1/admin/academic-programs/{program.id}/subjects",
        headers=auth_headers(str(admin.id), "super_admin"),
        json={"subject_ids": [987654]},
    )
    assert response.status_code == 422


def test_academic_catalogue_migration_is_additive_and_rls_protected():
    from pathlib import Path

    migration = Path(__file__).parents[1] / "sql_migrations" / "011_academic_program_catalogue.sql"
    source = migration.read_text(encoding="utf-8").lower()
    assert "create table if not exists public.academic_programs" in source
    assert "create table if not exists public.academic_program_subjects" in source
    assert "on conflict (code) do nothing" in source
    assert "enable row level security" in source
    assert "drop table" not in source
    assert "delete from public.subjects" not in source
