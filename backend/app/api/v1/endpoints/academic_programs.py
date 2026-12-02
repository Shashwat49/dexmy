from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.orm import Session, selectinload

from app.core.dependencies import require_permission
from app.db.session import get_db
from app.models.academic_program import AcademicProgram
from app.models.teacher import Subject
from app.models.user import User
from app.services.audit_service import record_admin_action

router = APIRouter()
admin_router = APIRouter()


class AcademicProgramCreate(BaseModel):
    code: str = Field(pattern="^[a-z0-9_]+$", min_length=2, max_length=80)
    name: str = Field(min_length=2, max_length=160)
    program_type: Literal["board", "exam"]
    region: str | None = Field(default=None, max_length=80)
    is_active: bool = True
    display_order: int = 100


class AcademicProgramUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=2, max_length=160)
    program_type: Literal["board", "exam"] | None = None
    region: str | None = Field(default=None, max_length=80)
    is_active: bool | None = None
    display_order: int | None = None


class AcademicProgramSubjectsUpdate(BaseModel):
    subject_ids: list[int] = Field(default_factory=list, max_length=50)


def _serialize(program: AcademicProgram) -> dict:
    return {
        "id": program.id,
        "code": program.code,
        "name": program.name,
        "program_type": program.program_type,
        "region": program.region,
        "is_active": program.is_active,
        "display_order": program.display_order,
        "subjects": [
            {"id": subject.id, "name": subject.name}
            for subject in sorted(program.subjects, key=lambda item: item.name.lower())
        ],
    }


@router.get("")
def list_public_academic_programs(db: Session = Depends(get_db)):
    programs = db.execute(
        select(AcademicProgram)
        .options(selectinload(AcademicProgram.subjects))
        .where(AcademicProgram.is_active.is_(True))
        .order_by(AcademicProgram.program_type.asc(), AcademicProgram.display_order.asc(), AcademicProgram.name.asc())
    ).scalars().all()
    return [_serialize(program) for program in programs]


@admin_router.get("")
def list_admin_academic_programs(
    include_inactive: bool = True,
    current_user: User = Depends(require_permission("package.read")),
    db: Session = Depends(get_db),
):
    query = select(AcademicProgram).options(selectinload(AcademicProgram.subjects))
    if not include_inactive:
        query = query.where(AcademicProgram.is_active.is_(True))
    programs = db.execute(query.order_by(AcademicProgram.program_type.asc(), AcademicProgram.display_order.asc())).scalars().all()
    return [_serialize(program) for program in programs]


@admin_router.post("", status_code=status.HTTP_201_CREATED)
def create_academic_program(
    payload: AcademicProgramCreate,
    current_user: User = Depends(require_permission("package.create")),
    db: Session = Depends(get_db),
):
    existing = db.execute(select(AcademicProgram).where(AcademicProgram.code == payload.code)).scalar_one_or_none()
    if existing is not None:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="An academic programme with this code already exists")
    program = AcademicProgram(**payload.model_dump())
    db.add(program)
    db.flush()
    record_admin_action(
        db,
        admin_user_id=current_user.id,
        action="academic_program.create",
        resource_type="academic_program",
        resource_id=program.id,
        new_values=payload.model_dump(),
    )
    db.commit()
    db.refresh(program)
    return _serialize(program)


@admin_router.patch("/{program_id}")
def update_academic_program(
    program_id: int,
    payload: AcademicProgramUpdate,
    current_user: User = Depends(require_permission("package.update")),
    db: Session = Depends(get_db),
):
    program = db.get(AcademicProgram, program_id)
    if program is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Academic programme not found")
    old_values = {
        "name": program.name,
        "program_type": program.program_type,
        "region": program.region,
        "is_active": program.is_active,
        "display_order": program.display_order,
    }
    changes = payload.model_dump(exclude_unset=True)
    for field, value in changes.items():
        setattr(program, field, value)
    db.flush()
    record_admin_action(
        db,
        admin_user_id=current_user.id,
        action="academic_program.update",
        resource_type="academic_program",
        resource_id=program.id,
        old_values=old_values,
        new_values={
            "name": program.name,
            "program_type": program.program_type,
            "region": program.region,
            "is_active": program.is_active,
            "display_order": program.display_order,
        },
    )
    db.commit()
    db.refresh(program)
    return _serialize(program)


@admin_router.put("/{program_id}/subjects")
def update_academic_program_subjects(
    program_id: int,
    payload: AcademicProgramSubjectsUpdate,
    current_user: User = Depends(require_permission("package.update")),
    db: Session = Depends(get_db),
):
    program = db.get(AcademicProgram, program_id)
    if program is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Academic programme not found")
    requested_ids = set(payload.subject_ids)
    subjects = db.execute(select(Subject).where(Subject.id.in_(requested_ids))).scalars().all() if requested_ids else []
    if len(subjects) != len(requested_ids):
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail="One or more subjects do not exist")
    old_ids = sorted(subject.id for subject in program.subjects)
    program.subjects = sorted(subjects, key=lambda item: item.name.lower())
    db.flush()
    record_admin_action(
        db,
        admin_user_id=current_user.id,
        action="academic_program.subjects.update",
        resource_type="academic_program",
        resource_id=program.id,
        old_values={"subject_ids": old_ids},
        new_values={"subject_ids": sorted(requested_ids)},
    )
    db.commit()
    db.refresh(program)
    return _serialize(program)
