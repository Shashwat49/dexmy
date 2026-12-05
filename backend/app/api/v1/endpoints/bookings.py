import uuid
from datetime import datetime

from fastapi import (
    APIRouter,
    Depends,
    HTTPException,
    status,
)
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session, aliased

from app.core.dependencies import get_current_user
from app.core.dependencies import get_current_admin
from app.db.session import get_db

from app.models.booking import (
    Booking,
    BookingStatus,
)
from app.models.classroom import ClassSession
from app.models.free_class import (
    StudentFreeClassUse,
)
from app.models.teacher import Subject
from app.models.user import User, UserRole

from app.schemas.booking import (
    AvailableSlotsRead,
    BookingCreate,
    BookingDetailRead,
    BookingRead,
    TeacherAssignmentRequest,
    TeacherAssignmentRead,
)

from app.schemas.classroom import (
    ClassSessionRead,
)

from app.services.booking_service import (
    create_booking_atomic,
    cancel_booking_atomic,
    assign_teacher_atomic,
    get_available_slots,
    get_free_class_status,
    validate_requested_slot,
)

from app.services.scheduling_service import (
    can_accept_booking,
)


router = APIRouter()

UNLIMITED_FREE_CLASS_STUDENT_ID = uuid.UUID(
    "c451405f-924b-411a-9ddf-049cc7127091"
)

# ============================================================
# AVAILABLE SLOTS
# ============================================================

@router.get(
    "/available-slots",
    response_model=AvailableSlotsRead,
)
def available_slots(
    subject_id: int,

    current_user: User = Depends(
        get_current_user
    ),

    db: Session = Depends(get_db),
):
    """
    Return available booking slots for tomorrow.

    Scheduling rules:
        - Tomorrow only
        - 10 AM to 10 PM IST
        - Student does not choose teacher
    """

    # --------------------------------------------------------
    # Student-only
    # --------------------------------------------------------

    if current_user.role != UserRole.student:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Only students can view booking slots.",
        )

    # --------------------------------------------------------
    # Subject exists
    # --------------------------------------------------------

    subject = db.get(
        Subject,
        subject_id,
    )

    if subject is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Subject not found.",
        )

    # --------------------------------------------------------
    # Get available slots
    # --------------------------------------------------------

    slots = get_available_slots(
        db=db,
        subject_id=subject_id,
    )

    from app.services.booking_service import (
        get_tomorrow_ist,
    )

    return AvailableSlotsRead(
        date=str(
            get_tomorrow_ist()
        ),
        timezone="Asia/Kolkata",
        slots=slots,
    )


# ============================================================
# CREATE BOOKING
# ============================================================

@router.post(
    "",
    response_model=BookingDetailRead,
    status_code=status.HTTP_201_CREATED,
)
def create_booking(
    payload: BookingCreate,

    current_user: User = Depends(
        get_current_user
    ),

    db: Session = Depends(get_db),
):
    """
    Create a confirmed class booking.

    The student chooses:
        - subject
        - time slot

    The student does NOT choose:
        - teacher (admin assigns later)
        - price
        - status

    Concurrency safety:
        This endpoint delegates to create_booking_atomic(),
        which acquires a SELECT FOR UPDATE row lock on the
        student row before re-validating the slot. This
        prevents duplicate bookings from concurrent requests.

    Idempotency:
        Provide idempotency_key (UUID) to make retries safe.
        If a booking with the same key already exists, it is
        returned without creating a new one.
    """

    # --------------------------------------------------------
    # Student-only
    # --------------------------------------------------------

    if current_user.role != UserRole.student:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Only students can book classes.",
        )

    # --------------------------------------------------------
    # Subject exists
    # --------------------------------------------------------

    subject = db.get(
        Subject,
        payload.subject_id,
    )

    if subject is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Subject not found.",
        )

    # --------------------------------------------------------
    # Validate requested slot (timezone + date + boundary).
    #
    # This is a lightweight check. The authoritative capacity
    # check happens INSIDE the lock in create_booking_atomic().
    # --------------------------------------------------------

    try:
        scheduled_at = validate_requested_slot(
            payload.scheduled_at
        )
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(exc),
        )

    # Idempotent retries must return the original booking before free/paid
    # entitlement or pricing decisions are evaluated again.
    if payload.idempotency_key is not None:
        existing = (
            db.query(Booking)
            .filter(Booking.idempotency_key == payload.idempotency_key)
            .first()
        )
        if existing is not None:
            if existing.student_id != current_user.id:
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail="This idempotency key is already in use.",
                )
            existing_student = db.get(User, existing.student_id)
            existing_teacher = db.get(User, existing.teacher_id) if existing.teacher_id else None
            existing_subject = db.get(Subject, existing.subject_id)
            db.commit()
            db.refresh(existing)
            return BookingDetailRead(
                id=existing.id,
                student_id=existing.student_id,
                student_name=existing_student.full_name if existing_student else "Unknown",
                teacher_id=existing.teacher_id,
                teacher_name=existing_teacher.full_name if existing_teacher else None,
                subject_id=existing.subject_id,
                subject_name=existing_subject.name if existing_subject else "Unknown",
                scheduled_at=existing.scheduled_at,
                duration_minutes=existing.duration_minutes,
                status=existing.status,
                price=float(existing.price) if existing.price is not None else None,
                created_at=existing.created_at,
                teacher_assignment_status=existing.teacher_assignment_status,
                idempotency_key=existing.idempotency_key,
            )

    # --------------------------------------------------------
    # Determine free vs paid
    # --------------------------------------------------------

    is_free, remaining_free = (
        get_free_class_status(
            db=db,
            student_id=current_user.id,
            subject_id=payload.subject_id,
        )
    )

    if current_user.id == UNLIMITED_FREE_CLASS_STUDENT_ID:
        is_free = True
        remaining_free = -1

    # --------------------------------------------------------
    # Determine price.
    #
    # IMPORTANT: teacher is not assigned yet so paid pricing
    # cannot depend on teacher rate at this stage.
    # --------------------------------------------------------

    if is_free:
        price = 0
    else:
        raise HTTPException(
            status_code=status.HTTP_501_NOT_IMPLEMENTED,
            detail=(
                "Paid class booking will be enabled "
                "after payment pricing is configured."
            ),
        )

    # --------------------------------------------------------
    # Create booking atomically.
    #
    # create_booking_atomic():
    #   1. Checks idempotency key.
    #   2. Acquires SELECT FOR UPDATE on student row.
    #   3. Re-validates slot inside the lock.
    #   4. Inserts Booking + StudentFreeClassUse + ClassSession.
    # --------------------------------------------------------

    try:
        booking = create_booking_atomic(
            db=db,
            student_id=current_user.id,
            subject_id=payload.subject_id,
            scheduled_at=scheduled_at,
            price=price,
            idempotency_key=payload.idempotency_key,
        )
    except IntegrityError as exc:
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="This booking conflicts with an existing booking.",
        ) from exc
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=str(exc),
        )

    db.commit()
    db.refresh(booking)

    # --------------------------------------------------------
    # Build response
    # --------------------------------------------------------

    student_user = db.get(
        User,
        booking.student_id,
    )

    return BookingDetailRead(
        id=booking.id,

        student_id=booking.student_id,

        student_name=(
            student_user.full_name
            if student_user
            else "Unknown"
        ),

        teacher_id=None,

        teacher_name=None,

        subject_id=booking.subject_id,

        subject_name=subject.name,

        scheduled_at=booking.scheduled_at,

        duration_minutes=(
            booking.duration_minutes
        ),

        status=booking.status,

        price=(
            float(booking.price)
            if booking.price is not None
            else None
        ),

        created_at=booking.created_at,

        teacher_assignment_status=(
            booking.teacher_assignment_status
        ),

        idempotency_key=booking.idempotency_key,
    )



# ============================================================
# MY BOOKINGS
# ============================================================

@router.get(
    "/me",
    response_model=list[BookingDetailRead],
)
def list_my_bookings(
    current_user: User = Depends(
        get_current_user
    ),

    db: Session = Depends(get_db),
):
    """
    Return the current user's bookings.
    """

    student_user = aliased(User)
    teacher_user = aliased(User)

    query = (
        db.query(Booking, student_user, teacher_user, Subject)
        .join(student_user, Booking.student_id == student_user.id)
        .outerjoin(teacher_user, Booking.teacher_id == teacher_user.id)
        .join(Subject, Booking.subject_id == Subject.id)
    )

    if current_user.role == UserRole.teacher:
        query = query.filter(Booking.teacher_id == current_user.id)
    elif current_user.role == UserRole.student:
        query = query.filter(Booking.student_id == current_user.id)
    else:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Not allowed.",
        )

    rows = query.order_by(Booking.scheduled_at.asc()).all()
    results = []

    for booking, student_user, teacher_user, subject in rows:
        results.append(
            BookingDetailRead(
                id=booking.id,
                student_id=booking.student_id,
                student_name=student_user.full_name if student_user else "Unknown",
                teacher_id=booking.teacher_id,
                teacher_name=teacher_user.full_name if teacher_user else None,
                subject_id=booking.subject_id,
                subject_name=subject.name if subject else "Unknown",
                scheduled_at=booking.scheduled_at,
                duration_minutes=booking.duration_minutes,
                status=booking.status,
                price=float(booking.price) if booking.price is not None else None,
                created_at=booking.created_at,
                teacher_assignment_status=booking.teacher_assignment_status,
            )
        )

    return results


# ============================================================
# CANCEL
# ============================================================

@router.patch(
    "/{booking_id}/cancel",
    response_model=BookingRead,
)
@router.post(
    "/{booking_id}/cancel",
    response_model=BookingRead,
    include_in_schema=False,
)
def cancel_booking(
    booking_id: uuid.UUID,

    current_user: User = Depends(
        get_current_user
    ),

    db: Session = Depends(get_db),
):
    """
    Cancel a booking.

    Atomically:
        1. Acquires a row lock on the booking.
        2. Validates the booking is cancellable.
        3. Sets booking.status = cancelled.
        4. Sets the linked ClassSession.status = cancelled.
        5. Restores free-class credit if the booking was free.
    """

    booking = db.get(
        Booking,
        booking_id,
    )

    if booking is None:

        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Booking not found",
        )

    # --------------------------------------------------------
    # Ownership — only the student or teacher may cancel
    # --------------------------------------------------------

    allowed_ids = {
        booking.student_id
    }

    if booking.teacher_id is not None:

        allowed_ids.add(
            booking.teacher_id
        )

    if current_user.id not in allowed_ids:

        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Not your booking",
        )

    # --------------------------------------------------------
    # Cancel atomically (row lock + session sync + credit)
    # --------------------------------------------------------

    try:
        booking = cancel_booking_atomic(
            db=db,
            booking=booking,
        )
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(exc),
        )

    db.commit()
    db.refresh(booking)

    return booking


# ============================================================
# LEGACY/COMPATIBILITY ADMIN ASSIGNMENT ROUTE
# ============================================================

@router.post(
    "/{booking_id}/assign-teacher",
    response_model=TeacherAssignmentRead,
)
def assign_teacher_compat(
    booking_id: uuid.UUID,
    payload: TeacherAssignmentRequest,
    current_user: User = Depends(get_current_admin),
    db: Session = Depends(get_db),
):
    """Compatibility route for clients using the booking-prefixed assignment URL."""
    booking = db.get(Booking, booking_id)
    if booking is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Booking not found.")
    try:
        booking = assign_teacher_atomic(
            db=db,
            booking=booking,
            teacher_id=payload.teacher_id,
            admin_id=current_user.id,
        )
    except IntegrityError as exc:
        db.rollback()
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="This teacher assignment conflicts with an existing assignment.") from exc
    except ValueError as exc:
        if str(exc) == "Teacher does not teach this subject.":
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc))
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc))

    db.commit()
    db.refresh(booking)
    student = db.get(User, booking.student_id)
    teacher = db.get(User, booking.teacher_id)
    subject = db.get(Subject, booking.subject_id)
    return TeacherAssignmentRead(
        booking_id=booking.id,
        student_id=booking.student_id,
        student_name=student.full_name if student else "Unknown",
        subject_id=booking.subject_id,
        subject_name=subject.name if subject else "Unknown",
        teacher_id=booking.teacher_id,
        teacher_name=teacher.full_name if teacher else "Unknown",
        scheduled_at=booking.scheduled_at,
        duration_minutes=booking.duration_minutes,
        teacher_assignment_status=booking.teacher_assignment_status,
    )



# ============================================================
# CLASS SESSION
# ============================================================

@router.get(
    "/{booking_id}/session",
    response_model=ClassSessionRead,
)
def get_booking_session(
    booking_id: uuid.UUID,

    current_user: User = Depends(
        get_current_user
    ),

    db: Session = Depends(get_db),
):
    """
    Return the classroom session for a booking.

    A student may access their session even before
    a teacher has been assigned, but the actual JOIN
    permission will be handled by the classroom layer.
    """

    booking = db.get(
        Booking,
        booking_id,
    )

    if booking is None:

        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Booking not found",
        )

    # --------------------------------------------------------
    # Ownership
    # --------------------------------------------------------

    allowed_ids = {
        booking.student_id
    }

    if booking.teacher_id is not None:

        allowed_ids.add(
            booking.teacher_id
        )

    if current_user.id not in allowed_ids:

        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Not your booking",
        )

    # --------------------------------------------------------
    # Find session
    # --------------------------------------------------------

    session = (
        db.query(ClassSession)
        .filter(
            ClassSession.booking_id
            == booking_id
        )
        .first()
    )

    if session is None:

        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=(
                "Session not found for this booking"
            ),
        )

    return session