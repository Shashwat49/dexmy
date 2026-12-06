import asyncio
import uuid
from datetime import datetime, timedelta, timezone
from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Response, status, File, UploadFile
from sqlalchemy.orm import Session
from app.core.config import settings
from app.core.dependencies import get_current_user
from app.core.security import CLASSROOM_WS_TOKEN_TTL_SECONDS, create_classroom_ws_token
from app.db.session import get_db
from app.models.booking import Booking, BookingStatus
from app.models.classroom import ClassSession, PermissionEvent, PermissionType, SessionStatus
from app.models.user import User
from app.models.teacher import Subject
from app.schemas.classroom import JoinTokenRequest, JoinTokenResponse, ClassSessionRead, ClassNotesRead
from app.services.livekit_service import create_join_token
from app.models.classroom_content import ClassNotes, WhiteboardSnapshot, ClassroomPage
from app.services.storage_service import save_bytes_file, get_presigned_url, delete_file
from app.services.session_lifecycle import end_class_session, mark_student_no_show, queue_notes_generation
from app.websockets.connection_manager import manager
from pydantic import BaseModel
from sqlalchemy import desc

router = APIRouter()

class FileUploadResponse(BaseModel):
    file_url: str
    file_name: str

class ClassroomWebSocketTokenResponse(BaseModel):
    websocket_token: str
    expires_in: int

class WhiteboardPageResponse(BaseModel):
    page_id: str
    page_number: int
    page_type: str
    image_url: str | None = None

def _student_publish_sources(session_id: uuid.UUID, student_id: uuid.UUID, db: Session) -> list[str]:
    # Screen sharing is opt-in and must never be enabled by default.
    sources = {"camera", "microphone"}
    events = (db.query(PermissionEvent).filter(PermissionEvent.session_id == session_id, PermissionEvent.target_user_id == student_id).order_by(desc(PermissionEvent.created_at)).all())
    latest = {}
    for event in events:
        if event.permission not in latest:
            latest[event.permission] = event.granted
    mapping = {PermissionType.camera: "camera", PermissionType.mic: "microphone", PermissionType.screen_share: "screen_share"}
    for permission, granted in latest.items():
        source = mapping.get(permission)
        if source:
            if granted: sources.add(source)
            else: sources.discard(source)
    return sorted(sources)

@router.post("/join-token", response_model=JoinTokenResponse)
def get_join_token(payload: JoinTokenRequest, current_user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    session = db.get(ClassSession, payload.session_id)
    if session is None: raise HTTPException(status_code=404, detail="Session not found")
    booking = db.get(Booking, session.booking_id)
    if booking is None: raise HTTPException(status_code=404, detail="Booking not found")
    is_teacher = current_user.id == booking.teacher_id
    is_student = current_user.id == booking.student_id
    if not (is_teacher or is_student): raise HTTPException(status_code=403, detail="You are not part of this classroom")
    scheduled_at = booking.scheduled_at
    if scheduled_at.tzinfo is None:
        scheduled_at = scheduled_at.replace(tzinfo=timezone.utc)
    join_opens_at = scheduled_at - timedelta(minutes=5)
    if datetime.now(timezone.utc) < join_opens_at:
        raise HTTPException(status_code=403, detail="Classroom access opens 5 minutes before the scheduled class time.")
    sources = None if is_teacher else ["camera", "microphone", "screen_share"]
    token = create_join_token(room_name=session.livekit_room_name, identity=str(current_user.id), name=current_user.full_name, can_publish=is_teacher or bool(sources), publish_sources=sources, can_publish_data=True)
    return JoinTokenResponse(livekit_token=token, livekit_url=settings.LIVEKIT_URL, room_name=session.livekit_room_name)

@router.post("/sessions/{session_id}/websocket-token", response_model=ClassroomWebSocketTokenResponse)
def get_classroom_websocket_token(
    session_id: uuid.UUID,
    response: Response,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    session = db.get(ClassSession, session_id)
    if session is None:
        raise HTTPException(status_code=404, detail="Session not found")
    booking = db.get(Booking, session.booking_id)
    if booking is None:
        raise HTTPException(status_code=404, detail="Booking not found")
    if current_user.id not in (booking.teacher_id, booking.student_id):
        raise HTTPException(status_code=403, detail="You are not part of this classroom")

    response.headers["Cache-Control"] = "no-store"
    token = create_classroom_ws_token(
        subject=str(current_user.id),
        role=current_user.role.value,
        session_id=str(session_id),
    )
    return ClassroomWebSocketTokenResponse(
        websocket_token=token,
        expires_in=CLASSROOM_WS_TOKEN_TTL_SECONDS,
    )

@router.post("/sessions/{session_id}/end", response_model=ClassNotesRead)
async def end_session(session_id: uuid.UUID, current_user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    cs = db.get(ClassSession, session_id)
    if cs is None: raise HTTPException(status_code=404, detail="Session not found")
    booking = db.get(Booking, cs.booking_id)
    if current_user.id != booking.teacher_id: raise HTTPException(status_code=403, detail="Only the teacher can end the session")
    room = manager.rooms.get(session_id)
    if room and room.timer_started and cs.status not in (SessionStatus.ended, SessionStatus.cancelled):
        remaining = (
            (room.deadline - datetime.now(timezone.utc)).total_seconds()
            if room.timer_running and room.deadline
            else float(room.remaining_seconds or 0)
        )
        if remaining > 300:
            raise HTTPException(status_code=409, detail="End class is available only in the last 5 minutes")
    no_show = bool(room and not room.student_ever_joined)
    if no_show:
        mark_student_no_show(session_id, db)
        notes = None
    else:
        notes = end_class_session(session_id, db)
    if room:
        if room.timer_task and room.timer_task is not asyncio.current_task() and not room.timer_task.done():
            room.timer_task.cancel()
        reason = "student_no_show" if no_show else "teacher_ended"
        for ws in (room.teacher_ws, room.student_ws):
            if ws:
                try:
                    await ws.send_json({"type": "session_ended", "reason": reason})
                except Exception:
                    pass
        manager.rooms.pop(session_id, None)
    reason = "student_no_show" if no_show else "teacher_ended"
    if notes is None:
        return ClassNotesRead(session_id=session_id, pdf_url=None, generated_at=None, reason=reason)
    return ClassNotesRead(session_id=notes.session_id, pdf_url=get_presigned_url(notes.pdf_url, expires_in=3600), generated_at=notes.generated_at, reason=reason)

@router.post("/sessions/{session_id}/leave")
async def leave_session(session_id: uuid.UUID, current_user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    """End the classroom when a participant confirms a browser refresh/close."""
    cs = db.get(ClassSession, session_id)
    if cs is None:
        raise HTTPException(status_code=404, detail="Session not found")
    booking = db.get(Booking, cs.booking_id)
    if booking is None or current_user.id not in (booking.teacher_id, booking.student_id):
        raise HTTPException(status_code=403, detail="You are not part of this classroom")

    room = manager.rooms.get(session_id)
    cancelled_before_student_joined = room is None or not room.student_ever_joined
    if cs.status not in (SessionStatus.ended, SessionStatus.cancelled):
        # If the student never entered the classroom, do not charge either
        # side for a class that never took place.
        if cancelled_before_student_joined:
            cs.status = SessionStatus.ended
            cs.ended_at = datetime.now(timezone.utc)
            if booking.status not in (BookingStatus.cancelled, BookingStatus.no_show):
                booking.status = BookingStatus.cancelled
            db.commit()
        else:
            end_class_session(session_id, db)

    if room:
        if room.timer_task and room.timer_task is not asyncio.current_task() and not room.timer_task.done():
            room.timer_task.cancel()
        reason = "class_cancelled" if cancelled_before_student_joined else "participant_left"
        for ws in (room.teacher_ws, room.student_ws, room.pending_student):
            if ws:
                try:
                    await ws.send_json({"type": "session_ended", "reason": reason})
                except Exception:
                    pass
        manager.rooms.pop(session_id, None)
    return {"status": "ended"}


@router.get("/sessions/{session_id}/notes", response_model=ClassNotesRead)
def get_notes(session_id: uuid.UUID, current_user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    cs = db.get(ClassSession, session_id)
    if cs is None: raise HTTPException(status_code=404, detail="Session not found")
    booking = db.get(Booking, cs.booking_id)
    if current_user.id not in (booking.teacher_id, booking.student_id): raise HTTPException(status_code=403, detail="Not part of this classroom")
    notes = db.query(ClassNotes).filter(ClassNotes.session_id == session_id).first()
    if notes is None:
        # Recover notes for already-ended classes too; do not rely only on the
        # original in-memory end-class task having survived a deploy/restart.
        if cs.status == SessionStatus.ended and booking.status == BookingStatus.completed:
            queue_notes_generation(session_id)
        raise HTTPException(status_code=404, detail="Notes are still being generated")
    return ClassNotesRead(session_id=notes.session_id, pdf_url=get_presigned_url(notes.pdf_url, expires_in=3600), generated_at=notes.generated_at)

@router.post("/sessions/{session_id}/chat-file", response_model=FileUploadResponse)
async def upload_chat_file(session_id: uuid.UUID, file: UploadFile = File(...), current_user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    cs = db.get(ClassSession, session_id)
    if cs is None: raise HTTPException(status_code=404, detail="Session not found")
    booking = db.get(Booking, cs.booking_id)
    if current_user.id not in (booking.teacher_id, booking.student_id): raise HTTPException(status_code=403, detail="Not part of this classroom")
    contents = await file.read()
    if len(contents) > 20 * 1024 * 1024: raise HTTPException(status_code=413, detail="File too large (20MB max)")
    ext = file.filename.rsplit(".", 1)[-1].lower() if "." in file.filename else "bin"
    key = save_bytes_file(contents, f"chat_{session_id}", ext)
    return FileUploadResponse(file_url=get_presigned_url(key, expires_in=86400), file_name=file.filename)

def _page_payload(pages, db):
    payload = []
    for index, page in enumerate(pages, 1):
        image_key = page.image_url
        payload.append({
            "page_id": str(page.id),
            "page_number": index,
            "page_type": page.page_type,
            "image_url": get_presigned_url(image_key, expires_in=86400) if image_key else None,
        })
    return payload


def _reorder_pages_without_unique_conflicts(pages):
    # Move every existing row out of the positive position range before assigning
    # the final contiguous order; this avoids transient UNIQUE(session_id, position) collisions.
    for index, page in enumerate(pages, 1):
        page.position = -index
    return pages


async def _notify_page_change(session_id, payload):
    room = manager.get_room(session_id)
    # Page changes are ordered classroom state. Await both sends so the student
    # receives the committed server state before the mutation request completes.
    for ws in (room.teacher_ws, room.student_ws):
        if ws:
            try:
                await ws.send_json(payload)
            except Exception:
                pass


@router.post("/sessions/{session_id}/whiteboard-pages")
async def create_whiteboard_page(session_id: uuid.UUID, after_page_id: str | None = None, page_id: str | None = None, current_user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    cs = db.query(ClassSession).filter(ClassSession.id == session_id).with_for_update().first()
    if cs is None:
        raise HTTPException(status_code=404, detail="Session not found")
    booking = db.get(Booking, cs.booking_id)
    if current_user.id != booking.teacher_id:
        raise HTTPException(status_code=403, detail="Only the teacher can add slides")

    pages = db.query(ClassroomPage).filter(
        ClassroomPage.session_id == session_id
    ).order_by(ClassroomPage.position.asc()).all()
    after_index = len(pages) - 1
    if after_page_id:
        try:
            target_id = uuid.UUID(after_page_id)
            after_index = next((i for i, page in enumerate(pages) if page.id == target_id), after_index)
        except (ValueError, TypeError):
            pass
    insert_at = max(0, after_index + 1)

    client_page_id = None
    if page_id:
        try:
            client_page_id = uuid.UUID(page_id)
        except (ValueError, TypeError):
            raise HTTPException(status_code=400, detail="Invalid page ID")
        existing_page = db.get(ClassroomPage, client_page_id)
        if existing_page is not None and existing_page.session_id == session_id:
            return {
                "page": _page_payload([existing_page], db)[0],
                "page_id": str(existing_page.id),
                "page_number": existing_page.position,
            }
        if existing_page is not None:
            raise HTTPException(status_code=409, detail="Page ID already exists")

    _reorder_pages_without_unique_conflicts(pages)
    db.flush()
    page = ClassroomPage(
        id=client_page_id or uuid.uuid4(),
        session_id=session_id,
        position=-(len(pages) + 1),
        page_type="whiteboard",
    )
    db.add(page)
    db.flush()
    ordered = pages[:insert_at] + [page] + pages[insert_at:]
    for position, item in enumerate(ordered, 1):
        item.position = position
    db.add(WhiteboardSnapshot(
        session_id=session_id,
        snapshot_data={"strokes": []},
        image_url=None,
        page_number=insert_at + 1,
        page_id=page.id,
    ))
    db.commit()

    page_payload = {
        "page_id": str(page.id),
        "page_number": insert_at + 1,
        "page_type": "whiteboard",
        "image_url": None,
    }
    await _notify_page_change(session_id, {
        "type": "whiteboard_page_added",
        "page": page_payload,
        "insert_at": insert_at,
        "page_number": insert_at + 1,
    })
    return {
        "page": page_payload,
        "page_id": str(page.id),
        "page_number": insert_at + 1,
    }


@router.delete("/sessions/{session_id}/whiteboard-pages/{page_id}")
async def delete_whiteboard_page(session_id: uuid.UUID, page_id: uuid.UUID, background_tasks: BackgroundTasks, active_page_id: str | None = None, current_user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    cs = db.query(ClassSession).filter(ClassSession.id == session_id).with_for_update().first()
    if cs is None:
        raise HTTPException(status_code=404, detail="Session not found")
    booking = db.get(Booking, cs.booking_id)
    if current_user.id != booking.teacher_id:
        raise HTTPException(status_code=403, detail="Only the teacher can delete slides")

    pages = db.query(ClassroomPage).filter(
        ClassroomPage.session_id == session_id
    ).order_by(ClassroomPage.position.asc()).all()
    target = next((page for page in pages if page.id == page_id), None)
    if target is None:
        return {"deleted_page_id": str(page_id), "page_number": 1, "page_id": str(pages[0].id) if pages else None}
    if len(pages) <= 1:
        raise HTTPException(status_code=409, detail="A classroom must keep at least one slide")

    target_index = pages.index(target)
    snapshots = db.query(WhiteboardSnapshot).filter(
        WhiteboardSnapshot.session_id == session_id,
        WhiteboardSnapshot.page_id == target.id,
    ).all()
    object_keys = {key for key in [target.image_url, *(snapshot.image_url for snapshot in snapshots)] if key}

    active_id = None
    try:
        active_id = uuid.UUID(active_page_id) if active_page_id else None
    except (ValueError, TypeError):
        pass

    remaining = [page for page in pages if page.id != target.id]
    active_page = next((page for page in remaining if page.id == active_id), None)
    if active_page is None:
        active_page = remaining[min(target_index, len(remaining) - 1)]

    # Move every row out of the positive position range before compacting it.
    # Otherwise deleting a middle page can collide with the unique
    # (session_id, position) constraint when a later page shifts into its slot.
    _reorder_pages_without_unique_conflicts(pages)
    db.flush()
    db.query(WhiteboardSnapshot).filter(
        WhiteboardSnapshot.page_id == target.id
    ).delete(synchronize_session=False)
    db.delete(target)
    db.flush()
    # The full page set was already moved to unique negative positions above.
    # The target row is now deleted, so the remaining negative positions are
    # unique and the positive range is free. Assign final positions directly;
    # re-running the helper here can collide with another row's temporary
    # negative position while SQLAlchemy flushes the updates.
    for position, page in enumerate(remaining, 1):
        page.position = position
    db.commit()

    for key in object_keys:
        background_tasks.add_task(delete_file, key)

    active_position = next(i for i, page in enumerate(remaining, 1) if page.id == active_page.id)
    await _notify_page_change(session_id, {
        "type": "whiteboard_page_deleted",
        "deleted_page_id": str(target.id),
        "deleted_index": target_index,
        "page_number": active_position,
        "page_id": str(active_page.id),
    })
    return {
        "deleted_page_id": str(target.id),
        "page_number": active_position,
        "page_id": str(active_page.id),
    }

@router.get("/sessions/{session_id}", response_model=None)
def get_session_status(session_id: uuid.UUID, current_user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    cs = db.get(ClassSession, session_id)
    if cs is None: raise HTTPException(status_code=404, detail="Session not found")
    booking = db.get(Booking, cs.booking_id)
    if current_user.id not in (booking.teacher_id, booking.student_id): raise HTTPException(status_code=403, detail="Not part of this classroom")
    subject = db.get(Subject, booking.subject_id)
    return {"id": cs.id, "booking_id": cs.booking_id, "livekit_room_name": cs.livekit_room_name, "status": cs.status, "booking_status": booking.status if booking else None, "started_at": cs.started_at, "ended_at": cs.ended_at, "subject_name": subject.name if subject else "Class"}
